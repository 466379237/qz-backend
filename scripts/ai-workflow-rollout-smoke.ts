import 'dotenv/config';
import { and, asc, desc, eq, gt } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  aiWorkflows,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  sysConfigs,
} from '../src/db/schema.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';
import { aiModeService } from '../src/modules/data-analysis/providers/aiMode.provider.js';
import {
  resolveStockEvalRollout,
  updateWorkflowConfig,
  STOCK_EVAL_WORKFLOW_KEY,
} from '../src/modules/ai-workflow/rollout.service.js';

/**
 * B5 灰度与回落冒烟（拆解 T21~T24 / AC-01、AC-02、AC-03、AC-12）
 *
 * 口径：
 *   - 开关只走 sys_configs，本脚本通过 updateWorkflowConfig（PUT 同一函数）改配置，不改代码/不重启进程；
 *   - AC-01/AC-03 的「逐字段同构」按 legacy runEval 的 11 个字段做 key 集合比对；
 *   - 工作流路径为真实引擎执行（真实 LLM 调用）；可用 `--stub-llm` 以确定性桩替代模型输出；
 *   - 测试产生的 run/trace 在结束时按 id 区间清理，不污染 dev 库。
 *
 * 前置：dev 库需已执行 167SeedStockEvalWorkflow.sql（npm run migrate:ai-workflow）。
 */

const STUB_LLM = process.argv.includes('--stub-llm');
const TEST_USER_ID = 1;
const KEYWORD = '600519';

/**
 * 冻结行情快照（B8：去掉实时行情相等断言的非确定性）
 *
 * 原实现直接拿 stockPriceService 实时行情做「AC-01 与回落结果价格/日期一致」的相等断言，
 * 盘中两次串行取价必然逐笔漂移，重跑也会挂。这里只保留 DB 身份解析（确定性），
 * 行情替换为固定快照，使断言比较的始终是同一份数据，而不是放宽比较口径。
 */
const FIXED_QUOTE = {
  code: KEYWORD,
  name: '贵州茅台',
  price: 1500,
  changePct: 0.5,
  volume: 25000,
  volumeText: '2.5万手',
  prevClose: 1492.54,
  dataDate: '2026-11-05',
  dataTime: '15:00:00',
};

function freezeMarketSnapshot(): void {
  (stockEvalService as any).resolveMarketSnapshot = async (keyword: string) => {
    const identity = await (stockEvalService as any).resolveStockIdentity(keyword);
    if (!identity?.code) return { identity: null, quote: null };
    return {
      identity,
      quote: { ...FIXED_QUOTE, code: identity.code, name: identity.name || FIXED_QUOTE.name },
    };
  };
}

/** legacy runEval 的返回字段集合（AC-01/AC-03 同构比对基准，按字典序排列与 keysOf 对齐） */
const LEGACY_KEYS = [
  'bundle', 'holderInfo', 'keyword', 'marginInfo', 'marketQuote',
  'parseMessage', 'parseOk', 'parsed', 'result', 'usedAiMode', 'usedAiModel',
];

let passed = 0;
let failed = 0;

function check(condition: boolean, label: string, extra?: unknown) {
  if (condition) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.log(`  FAIL  ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`);
  }
}

function section(title: string) {
  console.log(`\n===== ${title} =====`);
}

function keysOf(value: any): string[] {
  return value && typeof value === 'object' ? Object.keys(value).sort() : [];
}

const CONFIG_KEYS = [
  'ai_workflow_enabled',
  'ai_workflow_rollout_user_ids',
  'ai_workflow_stock_eval_v1_enabled',
  'ai_workflow_fallback_policy',
  'ai_workflow_max_llm_calls',
  'ai_workflow_max_steps',
  // 缺口 1 修复：用节点超时制造「普通失败」，验证非配额失败仍回落
  'ai_workflow_node_timeout_ms',
];

async function readConfig(key: string): Promise<string> {
  const db = getDb();
  const rows = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, key)).limit(1);
  return String(rows[0]?.configValue ?? '');
}

async function restoreConfig(key: string, value: string): Promise<void> {
  const db = getDb();
  await db.update(sysConfigs)
    .set({ configValue: value, updatedAt: new Date() } as any)
    .where(eq(sysConfigs.configKey, key));
}

/** 工作流定义必须存在（缺失时给出明确指引，不在测试里静默造数据） */
async function requireWorkflow(): Promise<{ workflowId: number; versionId: number }> {
  const db = getDb();
  const rows = await db.select().from(aiWorkflows)
    .where(and(eq(aiWorkflows.workflowKey, STOCK_EVAL_WORKFLOW_KEY), eq(aiWorkflows.status, 'PUBLISHED')))
    .limit(1);
  if (!rows.length) {
    throw new Error(
      `stock_eval_v1 未发布。请先执行：npm run migrate:ai-workflow（167SeedStockEvalWorkflow.sql）`,
    );
  }
  const workflowId = Number(rows[0].id);
  const versionId = Number(rows[0].currentVersionId ?? 0);
  if (!versionId) throw new Error('stock_eval_v1 的 current_version_id 为空，请重跑 167 迁移');
  return { workflowId, versionId };
}

/** 统计工作流 run 条数 / 最大 runId（用于「新增 0 条」断言与收尾清理） */
async function runStats(workflowId: number): Promise<{ count: number; maxId: number }> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflowId));
  return {
    count: rows.length,
    maxId: rows.reduce((max, row) => Math.max(max, Number(row.id)), 0),
  };
}

async function latestRun(workflowId: number) {
  const db = getDb();
  const rows = await db.select().from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflowId))
    .orderBy(desc(aiWorkflowRuns.id))
    .limit(1);
  return rows[0] ?? null;
}

async function fetchSteps(runId: number) {
  const db = getDb();
  return db.select().from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, runId))
    .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
}

/** 清理本次测试产生的 run 与 trace（只删 runId > startMaxId 的行） */
async function cleanupRuns(workflowId: number, startMaxId: number): Promise<void> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns)
    .where(and(eq(aiWorkflowRuns.workflowId, workflowId), gt(aiWorkflowRuns.id, startMaxId)));
  const ids = rows.map((row) => Number(row.id));
  if (!ids.length) return;
  for (const id of ids) {
    await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, id));
    await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, id));
  }
}

/** 设置一组灰度配置（走 T24 的写接口函数，顺带验证 key 白名单与值校验） */
async function applyConfig(pairs: Array<[string, string]>): Promise<void> {
  for (const [key, value] of pairs) {
    await updateWorkflowConfig(key, value);
  }
}

/** 可用模式/模型探测：没有配置时直接失败提示，避免白跑 */
async function assertAiConfigured(): Promise<{ modeId: number; modelId: number }> {
  const mode = await stockEvalService.resolveStockEvalAiMode({ requireEnabled: true });
  const model = await stockEvalService.resolveStockEvalAiModel();
  return { modeId: Number(mode.id), modelId: Number(model.id) };
}

async function main() {
  await initDatabase();
  freezeMarketSnapshot();
  const { workflowId } = await requireWorkflow();
  const ai = await assertAiConfigured();
  console.log(`stock_eval_v1 workflowId=${workflowId}；模式=${ai.modeId}，模型=${ai.modelId}；LLM=${STUB_LLM ? '桩' : '真实调用'}`);

  if (STUB_LLM) {
    // 仅用于无外网/无额度的环境：桩返回一份合法的 stock_eval 结构，保证引擎链路可测
    (aiModeService as any).run = async (_modeId: number, dto: any) => ({
      run: { id: 0, status: 'success', temperature: dto?.temperature, promptTokens: 0, completionTokens: 0, costYuan: 0 },
      parseStatus: 'json',
      parseResult: {
        stocks: [{
          code: KEYWORD,
          name: '贵州茅台',
          assessment: '桩数据：用于链路验证',
          suggest: '观望',
          advice: '桩数据：无实际建议',
          strategyAnalysis: [],
        }],
      },
      responseLog: '{"stub":true}',
    });
  }

  const originals = new Map<string, string>();
  for (const key of CONFIG_KEYS) originals.set(key, await readConfig(key));
  const statsBefore = await runStats(workflowId);

  try {
    // ---------- 1. 灰度判定矩阵（T21） ----------
    section('1. 灰度判定（三条与关系 + 白名单语义 + 脏值容错）');
    await applyConfig([
      ['ai_workflow_enabled', 'false'],
      ['ai_workflow_rollout_user_ids', '*'],
      ['ai_workflow_stock_eval_v1_enabled', 'true'],
    ]);
    let decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(!decision.useWorkflow && decision.reason === 'workflow_disabled', `总开关关闭 → 旧路径（${decision.reason}）`);

    await applyConfig([['ai_workflow_enabled', 'true'], ['ai_workflow_rollout_user_ids', '']]);
    decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(!decision.useWorkflow && decision.reason === 'rollout_empty', `白名单空 → 全关（${decision.reason}）`);

    await applyConfig([['ai_workflow_rollout_user_ids', '2,3']]);
    decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(!decision.useWorkflow && decision.reason === 'not_in_rollout', `不在白名单 → 旧路径（${decision.reason}）`);

    await applyConfig([['ai_workflow_rollout_user_ids', '*'], ['ai_workflow_stock_eval_v1_enabled', 'false']]);
    decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(!decision.useWorkflow && decision.reason === 'stock_eval_v1_disabled', `单流程开关关闭 → 旧路径（${decision.reason}）`);

    await applyConfig([['ai_workflow_stock_eval_v1_enabled', 'true']]);
    decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(decision.useWorkflow && decision.reason === 'enabled', `三条全满足 → 工作流（${decision.reason}）`);

    // 脏值场景：模拟「有人绕过接口直接改库」，读取侧必须容错且不误放行
    await restoreConfig('ai_workflow_rollout_user_ids', '2,abc');
    decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(!decision.useWorkflow && decision.reason === 'not_in_rollout', '脏值 token 被丢弃（abc）且不误放行');
    await applyConfig([['ai_workflow_rollout_user_ids', '*']]);
    decision = await resolveStockEvalRollout(TEST_USER_ID);
    check(decision.useWorkflow && decision.reason === 'enabled', `脏值修复后重新放行（${decision.reason}）`);
    check(decision.fallbackPolicy === 'legacy_on_error', `失败回落策略可读（${decision.fallbackPolicy}）`);

    let rejected = false;
    try {
      await updateWorkflowConfig('ai_workflow_unknown_key', 'x');
    } catch {
      rejected = true;
    }
    check(rejected, 'PUT 白名单拒绝未知 key');
    rejected = false;
    try {
      await updateWorkflowConfig('ai_workflow_enabled', 'maybe');
    } catch {
      rejected = true;
    }
    check(rejected, 'PUT 布尔值校验拒绝非法值');

    // ---------- 2. AC-01 总开关关闭 → 旧路径 ----------
    section('2. AC-01 灰度关闭（enabled=false / 白名单 * / 单流程 true）');
    await applyConfig([
      ['ai_workflow_enabled', 'false'],
      ['ai_workflow_rollout_user_ids', '*'],
      ['ai_workflow_stock_eval_v1_enabled', 'true'],
    ]);
    const before01 = await runStats(workflowId);
    const legacy01: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    const after01 = await runStats(workflowId);
    check(after01.count === before01.count, `runs 新增 0 条（实际新增 ${after01.count - before01.count}）`);
    check(JSON.stringify(keysOf(legacy01)) === JSON.stringify(LEGACY_KEYS), `返回字段与 legacy 11 项逐一相同（${keysOf(legacy01).join(',')}）`);
    check(legacy01.workflowRunId === undefined && legacy01.fallbackUsed === undefined, '旧路径响应不含 workflowRunId / fallbackUsed');
    check(!!legacy01.parsed?.code && !!legacy01.parsed?.name, `parsed 结构有效（code=${legacy01.parsed?.code}, name=${legacy01.parsed?.name}）`);

    // ---------- 3. AC-03 单流程开关关闭 ----------
    section('3. AC-03 单流程开关独立生效（enabled=true / 白名单 * / 单流程 false）');
    await applyConfig([['ai_workflow_enabled', 'true'], ['ai_workflow_stock_eval_v1_enabled', 'false']]);
    const before03 = await runStats(workflowId);
    const legacy03: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    const after03 = await runStats(workflowId);
    check(after03.count === before03.count, `runs 新增 0 条（实际新增 ${after03.count - before03.count}）`);
    check(JSON.stringify(keysOf(legacy03)) === JSON.stringify(LEGACY_KEYS), '返回字段与 legacy 同构');
    check(legacy03.parsed?.code === legacy01.parsed?.code, `新旧路径同一标的关键字段一致（code=${legacy03.parsed?.code}）`);

    // ---------- 4. AC-02 三条全满足 → 工作流 ----------
    section('4. AC-02 灰度开启 → 工作流路径（7 步 / llm_calls=1 / workflowRunId）');
    await applyConfig([
      ['ai_workflow_enabled', 'true'],
      ['ai_workflow_rollout_user_ids', String(TEST_USER_ID)],
      ['ai_workflow_stock_eval_v1_enabled', 'true'],
      ['ai_workflow_fallback_policy', 'legacy_on_error'],
      ['ai_workflow_max_llm_calls', '4'],
    ]);
    const before02 = await runStats(workflowId);
    const wfResult: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    const after02 = await runStats(workflowId);
    const run02 = await latestRun(workflowId);
    check(after02.count === before02.count + 1, `runs 新增 1 条（实际 ${after02.count - before02.count}）`);
    check(run02?.status === 'SUCCESS', `run status=SUCCESS（实际 ${run02?.status}）`);
    check(Number(run02?.totalSteps) === 7, `total_steps=7（实际 ${run02?.totalSteps}）`);
    check(Number(run02?.llmCalls) >= 1, `llm_calls≥1（实际 ${run02?.llmCalls}；节点数=1，差额=provider 内部 JSON 修复/占位纠偏重试）`);
    check(typeof wfResult.workflowRunId === 'number', `响应含 workflowRunId（${wfResult.workflowRunId}）`);
    check(wfResult.fallbackUsed === false, '成功路径 fallbackUsed=false');
    check(wfResult.parsed?.code === KEYWORD, `工作流输出含权威 code（${wfResult.parsed?.code}）`);
    check(Number(run02?.fallbackUsed) === 0, '成功路径 run.fallback_used=0');
    if (run02) {
      const steps02 = await fetchSteps(Number(run02.id));
      check(steps02.length === 7, `trace 7 条（实际 ${steps02.length}）`);
      check(steps02.every((s: any) => s.status === 'SUCCESS'), '7 条 trace 全部 SUCCESS');
      const chain = steps02.map((s: any) => s.nodeKey).join(',');
      check(chain === 'start,buildContext,evaluate,backfill,placeholder,contract,end', `节点链符合定义（${chain}）`);
    } else {
      check(false, '未取到工作流 run 记录');
    }

    // ---------- 5. 失败回落（legacy_on_error） ----------
    // 用节点超时制造「链路侧普通失败」：它不是配额类，必须仍回落 legacy。
    section('5. 失败回落：节点超时强制工作流失败 → 自动回旧路径');
    await applyConfig([
      ['ai_workflow_fallback_policy', 'legacy_on_error'],
      ['ai_workflow_node_timeout_ms', '1'],
    ]);
    const before05 = await runStats(workflowId);
    const fallbackResult: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    const after05 = await runStats(workflowId);
    const run05 = await latestRun(workflowId);
    check(after05.count === before05.count + 1, `仍产生 1 条 run（失败留痕，实际 ${after05.count - before05.count}）`);
    check(run05?.status === 'FAILED', `run status=FAILED（实际 ${run05?.status}）`);
    check(Number(run05?.errorCode) === 2001, `run error_code=2001（实际 ${run05?.errorCode}）`);
    check(Number(run05?.fallbackUsed) === 1, `run fallback_used=1（实际 ${run05?.fallbackUsed}）`);
    check(fallbackResult.fallbackUsed === true, `响应 fallbackUsed=true（实际 ${fallbackResult.fallbackUsed}）`);
    check(typeof fallbackResult.workflowRunId === 'number', `响应保留失败 run 的 workflowRunId（${fallbackResult.workflowRunId}）`);
    check(String(run05?.errorMessage || '').includes('NODE_TIMEOUT'), `error_message 保留原错误码（${run05?.errorMessage}）`);
    check(fallbackResult.parsed?.code === legacy01.parsed?.code, `用户侧无感：关键字段与 AC-01 一致（code=${fallbackResult.parsed?.code}）`);
    check(fallbackResult.parsed?.name === legacy01.parsed?.name, `name 一致（${fallbackResult.parsed?.name}）`);
    check(JSON.stringify(fallbackResult.marketQuote?.price ?? null) === JSON.stringify(legacy01.marketQuote?.price ?? null), `marketQuote.price 一致（${fallbackResult.marketQuote?.price}）`);
    check(String(fallbackResult.marketQuote?.dataDate || '') === String(legacy01.marketQuote?.dataDate || ''), `marketQuote.dataDate 一致（${fallbackResult.marketQuote?.dataDate}）`);
    check(!!(fallbackResult.parsed?.suggest || fallbackResult.parsed?.advice || fallbackResult.parsed?.assessment), '回落结果仍有可用结论字段');

    // ---------- 5b. 配额失败不回落 ----------
    // max_steps 属于配额类：即使 policy=legacy_on_error 也不能回落，否则 legacy 会再花一整轮。
    section('5b. 配额失败不回落：max_steps=1 → 直接报错，fallback_used=0');
    await applyConfig([
      ['ai_workflow_fallback_policy', 'legacy_on_error'],
      ['ai_workflow_node_timeout_ms', '60000'],
      ['ai_workflow_max_steps', '1'],
    ]);
    const before05b = await runStats(workflowId);
    let quotaError: any = null;
    try {
      await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    } catch (error: any) {
      quotaError = error;
    }
    const after05b = await runStats(workflowId);
    const run05b = await latestRun(workflowId);
    check(after05b.count === before05b.count + 1, `配额失败仍留 1 条 run（实际 ${after05b.count - before05b.count}）`);
    check(run05b?.status === 'FAILED', `配额失败 run status=FAILED（实际 ${run05b?.status}）`);
    check(Number(run05b?.fallbackUsed) === 0, `配额失败不回落：fallback_used=0（实际 ${run05b?.fallbackUsed}）`);
    check(quotaError !== null, '配额失败直接抛错，不返回 legacy 结果');
    check(String(quotaError?.message || '').includes('quota_exceeded'), `错误信息标记 quota_exceeded（${quotaError?.message}）`);

    // ---------- 6. fail_fast 不回落 ----------
    section('6. fail_fast：工作流失败直接抛错，不回落');
    await applyConfig([['ai_workflow_fallback_policy', 'fail_fast']]);
    let failFastError: any = null;
    try {
      await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    } catch (error: any) {
      failFastError = error;
    }
    check(failFastError !== null, 'fail_fast 下请求抛错');
    check(Number(failFastError?.code) === 2001, `错误码 2001（实际 ${failFastError?.code}）`);
    check(String(failFastError?.errorCode || '').length > 0, `抛出对象保留引擎 errorCode（${failFastError?.errorCode}）`);
    check(String(failFastError?.message || '').includes('超过最大步数'), '错误信息含原错误原因');

    // ---------- 7. AC-12 改回 false 立即生效 ----------
    section('7. AC-12 回滚演练：改配置即回旧路径（同进程、无缓存、无重启）');
    await applyConfig([['ai_workflow_enabled', 'false'], ['ai_workflow_max_llm_calls', '4'], ['ai_workflow_max_steps', '20']]);
    const rollback = await resolveStockEvalRollout(TEST_USER_ID);
    check(!rollback.useWorkflow && rollback.reason === 'workflow_disabled', `同一进程内下一次判定即回落（${rollback.reason}）`);
    const before07 = await runStats(workflowId);
    const rollbackResult: any = await stockEvalService.query({ keyword: KEYWORD } as any, TEST_USER_ID);
    const after07 = await runStats(workflowId);
    check(after07.count === before07.count, `回滚后 runs 新增 0 条（实际 ${after07.count - before07.count}）`);
    check(JSON.stringify(keysOf(rollbackResult)) === JSON.stringify(LEGACY_KEYS), '回滚后响应回到 legacy 11 字段');

    console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
  } finally {
    // 配置原样恢复（直接改 DB，避免校验函数因历史脏值再次拒绝）
    for (const [key, value] of originals.entries()) {
      await restoreConfig(key, value);
    }
    await cleanupRuns(workflowId, statsBefore.maxId);
    console.log('已恢复 sys_configs 原值并清理本轮测试 run/trace');
  }

  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('\n[B5 rollout smoke] 失败:', error?.message || error);
  process.exit(1);
});
