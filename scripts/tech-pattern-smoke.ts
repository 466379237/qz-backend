import 'dotenv/config';
import { initDatabase, mysql } from '../src/config/database.js';
import { CONFIG } from '../src/config/index.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { TECH_PATTERN_JUDGE_WORKFLOW_KEY } from '../src/modules/ai-workflow/rollout.service.js';

/**
 * 通用技术面判断子工作流冒烟（tech_pattern_judge_v1）
 *
 * 覆盖：
 *   1) seed 定义是否已发布、节点数是否为 6；
 *   2) 实跑一次（1 次 LLM）并校验输出契约：authoritative / narrative / dataWarnings；
 *   3) 数据缺失降级（可用 --no-llm 只跑定义校验）。
 *
 * 用法：
 *   npx tsx scripts/tech-pattern-smoke.ts 600519
 *   npx tsx scripts/tech-pattern-smoke.ts 600519 --no-llm
 */

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
    return;
  }
  failed += 1;
  console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
}

async function main(): Promise<void> {
  const code = String(process.argv[2] || '600519').trim();
  const noLlm = process.argv.includes('--no-llm');
  await initDatabase();
  // 取日K会走 market_kline_v1（tool 节点），必须像 server 启动一样先初始化只读工具注册表
  const gate = await initToolHandlerRegistry();
  check(gate.ok === true, '只读工具注册表自检通过', gate);

  const conn = await mysql.createConnection(CONFIG.databaseUrl);
  const [wfRows] = await conn.query(
    'SELECT id, status, enabled, current_version_id FROM ai_workflows WHERE workflow_key = ? AND deleted_at IS NULL',
    [TECH_PATTERN_JUDGE_WORKFLOW_KEY],
  ) as any;
  check(Array.isArray(wfRows) && wfRows.length === 1, '工作流记录唯一存在', wfRows);
  if (!Array.isArray(wfRows) || !wfRows.length) {
    await conn.end();
    return;
  }
  const workflow = wfRows[0];
  check(String(workflow.status) === 'PUBLISHED', '状态为 PUBLISHED', workflow.status);
  check(Number(workflow.enabled) === 1, 'enabled=1', workflow.enabled);
  check(Number(workflow.current_version_id) > 0, 'current_version_id 非空', workflow.current_version_id);

  const [nodeRows] = await conn.query(
    `SELECT COUNT(*) AS cnt FROM ai_workflow_nodes n
     JOIN ai_workflow_versions v ON v.id = n.version_id
     JOIN ai_workflows w ON w.id = v.workflow_id
     WHERE w.workflow_key = ? AND v.version_no = 1`,
    [TECH_PATTERN_JUDGE_WORKFLOW_KEY],
  ) as any;
  check(Number(nodeRows?.[0]?.cnt) === 5, '节点数=5', nodeRows?.[0]);

  const [modelRows] = await conn.query(
    'SELECT id, model_name FROM ai_models WHERE enabled = 1 AND deleted_at IS NULL ORDER BY id LIMIT 1',
  ) as any;
  await conn.end();

  if (noLlm) {
    console.log(`\n结果: PASS=${passed} FAIL=${failed}（--no-llm 跳过实跑）`);
    process.exit(failed > 0 ? 1 : 0);
  }

  const modelId = Number(modelRows?.[0]?.id ?? 0);
  check(modelId > 0, '存在启用中的 ai_model', modelRows);
  if (!modelId) {
    console.log(`\n结果: PASS=${passed} FAIL=${failed}`);
    process.exit(1);
  }

  const outcome = await runWorkflow({
    workflowKey: TECH_PATTERN_JUDGE_WORKFLOW_KEY,
    userId: 0,
    triggerType: 'MANUAL',
    bizKey: code,
    input: { code, patternType: 'AUTO', modelId },
    expectedLlmCalls: 1,
  });

  const output = (outcome.output ?? {}) as Record<string, any>;
  const authoritative = (output.authoritative ?? {}) as Record<string, any>;
  const narrative = (output.narrative ?? {}) as Record<string, any>;
  const warnings = Array.isArray(output.dataWarnings) ? output.dataWarnings.map(String) : [];
  const stageValues = ['BUILD', 'PUMP', 'WASH', 'BREAK', 'EXIT', 'WATCH'];

  console.log(`\nrunId=${outcome.runId} status=${outcome.status} llmCalls=${outcome.llmCalls}`);
  check(outcome.status === 'SUCCESS', 'run 状态 SUCCESS', { status: outcome.status, error: outcome.errorMessage });
  check(typeof output.code === 'string' && output.code === code, '输出含 code', output.code);
  check(typeof authoritative.verdict === 'string' && authoritative.verdict.length > 0, '含 authoritative.verdict', authoritative.verdict);
  check(
    authoritative.stage == null || stageValues.includes(String(authoritative.stage)),
    'stage 在枚举内', authoritative.stage,
  );
  check(typeof narrative.conclusion === 'string' && narrative.conclusion.trim().length > 0, '含 narrative.conclusion');
  check(Array.isArray(narrative.evidence) && narrative.evidence.length > 0, '含 narrative.evidence');
  check(Array.isArray(narrative.riskWarnings) && narrative.riskWarnings.length > 0, '含 narrative.riskWarnings');
  check(warnings.some((item) => item.startsWith('CHIP_PROXY')), 'dataWarnings 标注筹码代理口径', warnings);
  check(warnings.some((item) => item.startsWith('MARKET_DIMENSION_UNSUPPORTED')), 'dataWarnings 标注盘面维度不支持', warnings);

  // 关键价位：破位价 + 压力线（多候选 + 斐波那契）
  const levels = (authoritative.levels ?? {}) as Record<string, any>;
  const close = Number(authoritative.metrics?.close ?? 0);
  check(typeof levels.breakLine === 'number' && levels.breakLine > 0, '含破位价 breakLine', levels);
  check(
    levels.resistancePrice == null || Number(levels.resistancePrice) > close,
    '压力线高于现价', { resistancePrice: levels.resistancePrice, close },
  );
  check(
    Array.isArray(levels.candidates) && levels.candidates.length >= 1 && levels.candidates.length <= 3,
    '压力候选 1-3 条', levels.candidates,
  );
  if (typeof levels.breakLine === 'number' && typeof levels.supportPrice === 'number') {
    check(
      Math.abs(levels.breakLine - levels.supportPrice * 0.97) <= 0.02,
      '破位价 = 支撑 × 0.97', { breakLine: levels.breakLine, support: levels.supportPrice },
    );
  }

  console.log('\n输出摘要:');
  console.log(JSON.stringify({
    verdict: authoritative.verdict,
    confidence: authoritative.confidence,
    stage: authoritative.stage,
    structure: authoritative.structure?.key,
    breakdown: {
      isBreakdown: authoritative.breakdown?.isBreakdown,
      fakeBreakdown: authoritative.breakdown?.fakeBreakdown,
      level: authoritative.breakdown?.level,
    },
    washoutEndHitCount: authoritative.washoutEndHitCount,
    levels: {
      supportPrice: authoritative.levels?.supportPrice,
      breakLine: authoritative.levels?.breakLine,
      resistancePrice: authoritative.levels?.resistancePrice,
      resistanceSource: authoritative.levels?.resistanceSource,
      candidates: authoritative.levels?.candidates,
    },
    riskFlags: (authoritative.riskFlags ?? []).map((item: any) => item.code),
    conclusion: narrative.conclusion,
    dataWarnings: warnings,
  }, null, 2));

  console.log(`\n结果: PASS=${passed} FAIL=${failed}`);
  // 显式退出：数据库连接池/LLM 客户端会保留句柄，不主动退出会让脚本挂住
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error: any) => {
  console.error('冒烟失败:', error?.message || error);
  process.exit(1);
});
