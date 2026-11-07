/**
 * 阶段一后端（U2）验收脚本：草稿试运行 / 节点单测 / 细分错误码
 *
 * 运行：npx tsx .dev-run/verify-u2.ts
 * 说明：
 *   - validate_only 用例不调模型；
 *   - live 用例会真调 1 次模型，运行前只读确认日级配额充足；
 *   - **不写 sys_configs**：配额逻辑一律用只读断言验证（历史做法「临时改全局 + 收尾还原」
 *     已两次留下 ai_workflow_daily_max_llm_calls=1 的残留）；
 *   - 不写业务表，不打开任何链路 enabled。
 */
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { getDb, initDatabase } from '../src/config/database.js';
import {
  preflightDailyQuota,
  readDailyUsage,
  resolveDailyQuotaLimits,
} from '../src/modules/ai-workflow/dailyQuota.js';
import { aiWorkflowDiagnosticsService } from '../src/services/aiWorkflowDiagnostics.service.js';
import { sysConfigService } from '../src/services/sysConfig.service.js';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: any) {
  if (ok) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail).slice(0, 600));
  }
}

async function scalar<T = any>(query: any): Promise<T> {
  const raw: any = await getDb().execute(query);
  const rows = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
  return (Array.isArray(rows) ? rows[0] : rows) as T;
}

function definitionWithLlm(input: string) {
  return {
    schemaVersion: 2,
    limits: {},
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'llm', nodeType: 'llm', nodeName: '模型', seq: 2, config: { directModel: true, modelId: 1, input } },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [
      { from: 'start', to: 'llm' },
      { from: 'llm', to: 'end' },
    ],
  };
}

async function readQuota() {
  const calls = await sysConfigService.getByKey('ai_workflow_daily_max_llm_calls');
  const cost = await sysConfigService.getByKey('ai_workflow_daily_max_cost_yuan');
  return { calls: calls?.configValue ?? null, cost: cost?.configValue ?? null };
}

async function main() {
  await initDatabase();
  console.log('===== A. 草稿试运行 validate_only（不调模型、不落 run）=====');
  const before = await scalar<{ c: number }>(sql`SELECT COUNT(*) AS c FROM ai_workflow_runs`);
  const a1: any = await aiWorkflowDiagnosticsService.trialRun(
    'review_overview_v1',
    { mode: 'validate_only', definition: definitionWithLlm('只回复 OK'), input: {} },
    1,
  );
  check('A1 validate_only 返回 valid=true', a1.valid === true, a1.errors);
  check('A2 统计节点/边/llm 数正确', a1.stats?.nodeCount === 3 && a1.stats?.edgeCount === 2 && a1.stats?.llmNodeCount === 1, a1.stats);
  check('A3 静态预估调用数 >= 1', Number(a1.stats?.estimatedLlmCalls ?? 0) >= 1, a1.stats);
  check('A4 definitionSource=request', a1.definitionSource === 'request');
  check('A5 返回 limits', a1.limits && a1.limits.maxSteps > 0, a1.limits);
  const after = await scalar<{ c: number }>(sql`SELECT COUNT(*) AS c FROM ai_workflow_runs`);
  check('A6 validate_only 未新增 run', Number(after.c) === Number(before.c), { before, after });

  const a2: any = await aiWorkflowDiagnosticsService.trialRun(
    'review_overview_v1',
    {
      mode: 'validate_only',
      definition: { schemaVersion: 2, limits: {}, nodes: [{ nodeKey: 'x', nodeType: 'llm', config: {} }], edges: [] },
    },
    1,
  );
  check('A7 非法定义返回 valid=false（HTTP 200 语义）', a2.valid === false && a2.errors.length === 1, a2.errors);
  check('A8 非法定义带细分 errorCode', typeof a2.errors?.[0]?.errorCode === 'string' && a2.errors[0].code > 0, a2.errors);

  console.log('===== B. 节点单测 validate_only =====');
  const b1: any = await aiWorkflowDiagnosticsService.testNode(
    { mode: 'validate_only', node: { nodeKey: 'end', nodeType: 'end', config: {} }, prevOutput: { hello: 'world' } },
    1,
  );
  check('B1 end 节点真实执行并返回 output', b1.valid === true && b1.executed === true && b1.output?.hello === 'world', b1);
  check('B2 end 节点不含模型调用', Number(b1.metrics?.llmCalls ?? -1) === 0, b1.metrics);
  check('B3 返回耗时字段', typeof b1.durationMs === 'number' && b1.durationMs >= 0, b1.durationMs);

  const b2: any = await aiWorkflowDiagnosticsService.testNode(
    { mode: 'validate_only', node: { nodeKey: 'llm', nodeType: 'llm', config: { modeId: 3 } }, input: { q: 'hi' } },
    1,
  );
  check('B4 llm 节点 validate_only 跳过模型', b2.valid === true && b2.llmSkipped === true && b2.executed === false, b2);
  check('B5 跳过时 metrics.llmCalls=0', Number(b2.metrics?.llmCalls ?? -1) === 0, b2.metrics);
  check('B6 给出 skipped 警告', Array.isArray(b2.warnings) && b2.warnings.some((w: string) => w.includes('未调用模型')), b2.warnings);

  const b3: any = await aiWorkflowDiagnosticsService.testNode(
    { mode: 'validate_only', node: { nodeKey: 'x', nodeType: 'rule', handlerKey: 'not_exists_xxx', config: {} } },
    1,
  );
  check('B7 未知 handler → valid=false + HANDLER_NOT_REGISTERED', b3.valid === false && b3.errors?.[0]?.errorCode === 'HANDLER_NOT_REGISTERED', b3.errors);

  console.log('===== C. live 真调模型（只读确认日级配额充足，不写全局配置）=====');
  const original = await readQuota();
  const dailyLimits = await resolveDailyQuotaLimits();
  const dailyUsage = await readDailyUsage();
  console.log(`  配额现值：calls=${original.calls} cost=${original.cost}；当日已用 ${dailyUsage.llmCalls} 次 / ${dailyUsage.costYuan} 元`);
  // 只读断言：配额充足才跑 live，不足就明确失败并提示人工处理，绝不临时改全局
  check(
    'C0 日级配额充足（只读断言：上限 > 当日已用 + 本次预计 3 次）',
    dailyLimits.maxLlmCalls !== null && dailyUsage.llmCalls + 3 < dailyLimits.maxLlmCalls,
    { limits: dailyLimits, used: dailyUsage },
  );

  const c1: any = await aiWorkflowDiagnosticsService.testNode(
    {
      mode: 'live',
      node: { nodeKey: 'llm', nodeType: 'llm', config: { directModel: true, modelId: 1, input: '只回复两个字：收到' } },
    },
    1,
  );
  check('C1 节点单测 live 真实执行', c1.valid === true && c1.executed === true && c1.llmSkipped === false, c1);
  check('C2 真实发生模型调用', Number(c1.metrics?.llmCalls ?? 0) >= 1, c1.metrics);
  check('C3 返回模型 output', Boolean(c1.output?.content || c1.output?.data), c1.output);
  check('C4 返回耗时 > 0', Number(c1.durationMs ?? 0) > 0, c1.durationMs);

  const c2: any = await aiWorkflowDiagnosticsService.trialRun(
    'review_overview_v1',
    { mode: 'live', definition: definitionWithLlm('只回复两个字：收到'), input: {} },
    1,
  );
  check('C5 试运行 live 标记 TRial', c2.mode === 'live' && c2.trial === true, { mode: c2.mode, trial: c2.trial });
  check('C6 试运行产生真实调用', Number(c2.outcome?.llmCalls ?? 0) >= 1, { llmCalls: c2.outcome?.llmCalls });
  check('C7 试运行 run 状态 SUCCESS', c2.outcome?.status === 'SUCCESS', c2.outcome?.status);

  const runRow = await scalar<any>(sql`
    SELECT run_scene, error_code, error_code_name FROM ai_workflow_runs WHERE id = ${c2.outcome.runId}
  `);
  check('C8 run_scene=TRIAL 落库', runRow?.run_scene === 'TRIAL', runRow);
  const stepRow = await scalar<any>(sql`
    SELECT error_code_name, error_message FROM ai_workflow_step_runs
    WHERE run_id = ${c2.outcome.runId} AND node_key = 'llm' ORDER BY id DESC LIMIT 1
  `);
  check('C9 step 有 error_code_name 列（成功为空）', stepRow !== undefined && stepRow !== null, stepRow);

  console.log('===== D. 配额判定（只读断言，不写全局配置）=====');
  // 需要「越过日上限」的场景用预计调用数逼近，而不是把全局值改成 1：
  // preflightDailyQuota 的判定就是 used + expected > limit，用超大 expected 等价覆盖同一条分支。
  const overLimit = await preflightDailyQuota({ expectedLlmCalls: (dailyLimits.maxLlmCalls ?? 0) + 1 });
  check('D1 预计调用越过日上限 → 判定触顶（llm_calls）', overLimit.exceeded && overLimit.reason === 'llm_calls', overLimit.detail);
  const underLimit = await preflightDailyQuota({ expectedLlmCalls: 1 });
  check('D2 当前用量 + 1 未超上限 → 放行', !underLimit.exceeded, underLimit.detail);
  check(
    'D3 全局日配额仍为 1000/15（只读回读）',
    dailyLimits.maxLlmCalls === 1000 && dailyLimits.maxCostYuan === 15,
    dailyLimits,
  );

  // 收尾：确认没有打开总开关/链路开关
  const switches = await scalar<any>(sql`
    SELECT SUM(CASE WHEN config_key = 'ai_workflow_enabled' AND config_value = 'false' THEN 1 ELSE 0 END) AS main_off,
           SUM(CASE WHEN config_key LIKE 'ai_workflow_%_enabled' AND config_key <> 'ai_workflow_enabled' AND config_value = 'false' THEN 1 ELSE 0 END) AS links_off
    FROM sys_configs
  `);
  check('E1 总开关仍 false', Number(switches?.main_off ?? 0) === 1, switches);
  check('E2 九条链路仍 enabled=0', Number(switches?.links_off ?? 0) >= 9, switches);

  console.log(`\n===== 汇总: PASS ${pass} / FAIL ${fail} =====`);
  // 连接池不关会一直挂住事件循环，这里显式收尾
  await (getDb() as any).$client.end().catch(() => undefined);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(async (error) => {
  console.error('验收脚本异常:', error);
  try {
    await (getDb() as any).$client.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
