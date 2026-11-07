import { getDb, initDatabase } from '../src/config/database.js';
import { aiWorkflowRegistryService } from '../src/services/aiWorkflowRegistry.service.js';
import { aiWorkflowAuthoringService } from '../src/services/aiWorkflowAuthoring.service.js';
import { aiWorkflowDiagnosticsService } from '../src/services/aiWorkflowDiagnostics.service.js';
import { normalizeDefinition } from '../src/modules/ai-workflow/definition.js';
import { resolveDefinitionLlmCallFactors } from '../src/modules/ai-workflow/llmCallFactor.js';
import { estimateExpectedLlmCalls, preflightLlmQuota } from '../src/modules/ai-workflow/preflight.js';
import { resolveEffectiveLimits } from '../src/modules/ai-workflow/runtime.js';
import { loadEngineConfig } from '../src/modules/ai-workflow/engine.js';

/**
 * 核对 stock_eval_v1 的配额口径（只读，不调模型）：
 *   A. 库里 published 定义的 limits
 *   B. 旧编辑器行为：只回传 nodes/edges → 生效上限是否退到全局 4
 *   C. 新行为：trial-run 继承线上 limits → 6
 *   D. K：无线索时 9（保守），补上模式后 5
 *   E. 预检：5 ≤ 6 不再拒绝
 */

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, extra?: any) {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`);
}

async function main() {
  await initDatabase();

  const [rows] = await (getDb() as any).$client.query(
    `SELECT v.definition FROM ai_workflow_versions v
     JOIN ai_workflows w ON w.id = v.workflow_id
     WHERE w.workflow_key = 'stock_eval_v1' AND v.id = w.current_version_id LIMIT 1`,
  );
  const publishedDefinition = rows[0]?.definition ?? null;
  console.log('\n===== A. 库里 published 定义 =====');
  check('published limits.maxLlmCalls = 6', Number(publishedDefinition?.limits?.maxLlmCalls) === 6, publishedDefinition?.limits);

  const detail: any = await aiWorkflowRegistryService.getWorkflowDetail('stock_eval_v1');
  console.log('\n===== B. registry 详情（编辑器的数据来源）=====');
  check('详情现在返回 limits', Boolean(detail?.limits), detail?.limits);
  check('详情 limits.maxLlmCalls = 6', Number(detail?.limits?.maxLlmCalls) === 6);

  const config = await loadEngineConfig();
  const bareDefinition = normalizeDefinition({ nodes: detail.nodes, edges: detail.edges });
  const bareLimits = resolveEffectiveLimits(bareDefinition, config);
  console.log('\n===== C. 旧行为：定义缺 limits 时的生效上限 =====');
  check('旧行为退到全局 4', bareLimits.maxLlmCalls === 4, { maxLlmCalls: bareLimits.maxLlmCalls });

  const factorsBare = await resolveDefinitionLlmCallFactors(bareDefinition, {});
  const estimateBare = estimateExpectedLlmCalls(bareDefinition, {}, bareLimits.batchMaxItems, factorsBare);
  console.log('\n===== D. 估算（无模式线索 vs 补模式）=====');
  check('无线索时 evaluate = 9（保守上界）', factorsBare.get('evaluate')?.factor === 9, factorsBare.get('evaluate'));
  const withLimits = { ...bareDefinition, limits: detail.limits };
  const effective = resolveEffectiveLimits(withLimits as any, config);
  check('定义带 limits 时生效上限 = 6', effective.maxLlmCalls === 6, { maxLlmCalls: effective.maxLlmCalls });

  const factorsConverged = await resolveDefinitionLlmCallFactors(withLimits as any, {}, { fallbackModeId: 4 });
  const estimateConverged = estimateExpectedLlmCalls(withLimits as any, {}, effective.batchMaxItems, factorsConverged);
  check('补上模式后 evaluate = 5', factorsConverged.get('evaluate')?.factor === 5, factorsConverged.get('evaluate'));
  check('估算收敛到 5 次', estimateConverged.value === 5, { value: estimateConverged.value, parts: estimateConverged.parts, conservative: estimateConverged.conservative });

  console.log('\n===== E. 预检：5 次 vs 上限 6 =====');
  const preflight = preflightLlmQuota({
    definition: withLimits as any,
    input: {},
    expectedLlmCalls: estimateConverged.value,
    maxLlmCalls: effective.maxLlmCalls,
    batchMaxItems: effective.batchMaxItems,
  });
  check('预检通过（不再 QUOTA_PREFLIGHT_EXCEEDED）', preflight.exceeded === false, preflight);
  const wouldOld = preflightLlmQuota({
    definition: withLimits as any,
    input: {},
    expectedLlmCalls: estimateBare.value,
    maxLlmCalls: 4,
    batchMaxItems: null,
  });
  check('对照：旧口径（9 次 vs 4）会拒绝', wouldOld.exceeded === true, { detail: wouldOld.detail });

  console.log('\n===== F. 试运行 validate_only（不调模型）=====');
  const trialBare: any = await aiWorkflowDiagnosticsService.trialRun(
    'stock_eval_v1',
    { mode: 'validate_only', definition: { nodes: detail.nodes, edges: detail.edges } },
    1,
  );
  check('只回传 nodes/edges 时继承线上 limits = 6', trialBare?.limits?.maxLlmCalls === 6, trialBare?.limits);
  check('带继承提示', Array.isArray(trialBare?.warnings) && trialBare.warnings.some((w: string) => w.includes('继承线上版本配额')), trialBare?.warnings);
  check('估算 = 5 且非保守', trialBare?.stats?.estimatedLlmCalls === 5 && trialBare?.stats?.conservative === false, trialBare?.stats);

  const trialFull: any = await aiWorkflowDiagnosticsService.trialRun(
    'stock_eval_v1',
    { mode: 'validate_only', definition: { nodes: detail.nodes, edges: detail.edges, limits: detail.limits } },
    1,
  );
  check('带 limits 时不触发继承提示', !trialFull?.warnings?.some((w: string) => w.includes('继承线上版本配额')), trialFull?.warnings);
  check('带 limits 时估算仍为 5', trialFull?.stats?.estimatedLlmCalls === 5, trialFull?.stats);

  console.log(`\n===== 汇总: PASS ${pass} / FAIL ${fail} =====`);
  await (getDb() as any).$client.end();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error('验收失败:', error);
  try {
    await (getDb() as any).$client.end();
  } catch {}
  process.exit(1);
});
