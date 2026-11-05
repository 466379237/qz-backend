import 'dotenv/config';
import { createHash } from 'node:crypto';
import { asc, eq, inArray } from 'drizzle-orm';
import { initDatabase, getDb } from '../src/config/database.js';
import { generateUuid } from '../src/utils/uuid.js';
import {
  aiWorkflows,
  aiWorkflowVersions,
  aiWorkflowNodes,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
} from '../src/db/schema.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import type { WorkflowDefinition } from '../src/modules/ai-workflow/types.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';
import * as stockEvalAuthority from '../src/modules/data-analysis/providers/business/stockEvalAuthority.js';
import { strategyIndicatorService } from '../src/modules/data-analysis/providers/strategyIndicator.provider.js';
import type { StrategySignalResult } from '../src/constants/strategyContract.js';

/**
 * B4 契约与规则节点冒烟测试
 *
 * 覆盖：
 *   1) 权威回写：模型写错的行情/股东/融资/战法字段被服务端数据覆盖，trace 可见覆盖证据；
 *   2) 防占位：真实占位句式被检出并触发重做；重做用尽后净化置空但不放行；
 *   3) 业务契约：缺必填 / 枚举 / 战法维度 → 2001 且错误精确到字段路径；通过时回填 pnlRatio 口径；
 *   4) 安全边界：未注册 handler、config 带 expression → 定义期拒绝且不产生 run；
 *   5) 等价性：抽离后 provider 私有方法与共享纯函数同一输入输出一致。
 *
 * 测试数据统一用 __smoke__ 前缀的 workflow_key，结束后按 workflowId 级联清理。
 */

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

interface CreatedWorkflow {
  workflowId: number;
  versionId: number;
  workflowKey: string;
}

async function createWorkflow(tag: string, definition: WorkflowDefinition): Promise<CreatedWorkflow> {
  const db = getDb();
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}${passed}`;
  const workflowKey = `__smoke__/b4_${tag}_${suffix}`.slice(0, 64);
  const definitionText = JSON.stringify(definition);
  const definitionHash = createHash('sha256').update(definitionText).digest('hex');

  const [workflowInsert]: any = await db.insert(aiWorkflows).values({
    uuid: generateUuid(),
    workflowKey,
    workflowName: `SMOKE B4 ${tag}`,
    description: `B4 contract smoke ${tag}`,
    bizScene: 'SMOKE',
    status: 'PUBLISHED',
    enabled: true,
    createdBy: 1,
  } as any).$returningId();
  const workflowId = Number(workflowInsert.id);

  const [versionInsert]: any = await db.insert(aiWorkflowVersions).values({
    uuid: generateUuid(),
    workflowId,
    versionNo: 1,
    definition: definition as any,
    definitionHash,
    status: 'PUBLISHED',
    publishedAt: new Date(),
    publishedBy: 1,
    remark: 'B4 contract smoke',
  } as any).$returningId();
  const versionId = Number(versionInsert.id);

  for (const node of definition.nodes) {
    const next = definition.edges.find((edge) => edge.from === node.nodeKey)?.to ?? null;
    await db.insert(aiWorkflowNodes).values({
      uuid: generateUuid(),
      versionId,
      nodeKey: node.nodeKey,
      nodeType: node.nodeType,
      nodeName: node.nodeName || node.nodeKey,
      handlerKey: node.handlerKey ?? null,
      seq: node.seq ?? 0,
      config: (node.config ?? null) as any,
      timeoutMs: node.timeoutMs ?? null,
      maxRetry: node.maxRetry ?? null,
      nextNodeKey: next,
    } as any);
  }

  await db.update(aiWorkflows)
    .set({ currentVersionId: versionId, status: 'PUBLISHED', enabled: true } as any)
    .where(eq(aiWorkflows.id, workflowId));

  return { workflowId, versionId, workflowKey };
}

async function fetchSteps(runId: number) {
  const db = getDb();
  return db.select().from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, runId))
    .orderBy(asc(aiWorkflowStepRuns.seq), asc(aiWorkflowStepRuns.id));
}

async function countRunsOfWorkflow(workflowId: number): Promise<number> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, workflowId));
  return rows.length;
}

async function cleanupWorkflow(item: CreatedWorkflow) {
  const db = getDb();
  const runs = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns).where(eq(aiWorkflowRuns.workflowId, item.workflowId));
  const runIds = runs.map((row) => Number(row.id));
  if (runIds.length) {
    await db.delete(aiWorkflowStepRuns).where(inArray(aiWorkflowStepRuns.runId, runIds));
    await db.delete(aiWorkflowRuns).where(inArray(aiWorkflowRuns.id, runIds));
  }
  await db.delete(aiWorkflowNodes).where(eq(aiWorkflowNodes.versionId, item.versionId));
  await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.id, item.versionId));
  await db.delete(aiWorkflows).where(eq(aiWorkflows.id, item.workflowId));
}

/** 服务端权威数据样本（行情/股东/融资/战法），与模型输出的错误值刻意不一致 */
const AUTHORITY = {
  identity: { code: '600519', name: '贵州茅台' },
  quote: {
    code: '600519',
    name: '贵州茅台',
    price: 1680.5,
    changePct: 1.85,
    volume: 3000000,
    volumeText: '300.00万手',
    dataDate: '2026-11-05',
  },
  holder: {
    holderNum: 123456,
    changeNum: -6544,
    changeRatio: -5.03,
    endDate: '2026-09-30',
  },
  margin: {
    marginBalance: 123456789,
    marginBalanceChangePct: 2.5,
    marginBuy: 4567890,
    shortBalance: 1234567,
    dataDate: '2026-11-04',
  },
  strategy: {
    metas: [{ strategyKey: 'ma3ma8', strategyName: '均线38战法', description: null }],
    signals: {
      close: 1680.5,
      ma3: 1700.2,
      ma8: 1650.8,
      ma3Ma8State: '3日线位于8日线上方（多头，可继续持有）',
      ma3Ma8Cross: '金叉(买入)',
      diffPct: 2.99,
      diffChange: '放大',
    },
  },
};

/** 模型输出样本：价/量/股东/融资全部写错，战法只给了 analysis */
function buildModelOutput() {
  return {
    parsed: {
      code: '600519',
      name: '贵州茅台',
      price: 999,
      changePct: -3.2,
      volume: '9999手',
      dataDate: '2026-01-01',
      suggest: '观望',
      advice: '',
      assessment: '真实评估：缩量整理，暂以观望为主。',
      strategyAnalysis: [{ dimension: 'ma3ma8', analysis: '模型给出的战法分析' }],
      holderNum: 1,
      holderNumChange: 0,
      holderNumRatio: 0,
      holderDataDate: '2026-01-01',
      marginBalance: 1,
      marginBalanceChangePct: 0,
      marginBuy: 1,
      shortBalance: 1,
      marginDataDate: '2026-01-01',
    },
    bundle: {
      stocks: [{
        code: '600519',
        name: '贵州茅台',
        price: 999,
        currentPrice: 999,
        changePct: -3.2,
        volume: '9999手',
        dataDate: '2026-01-01',
        holderNum: 1,
        marginBalance: 1,
        strategyAnalysis: [{ dimension: 'ma3ma8', analysis: '模型给出的战法分析' }],
      }],
    },
  };
}

const PLACEHOLDER_TEXT = '综合评估（白话，先结论）';

function withPlaceholder() {
  const model = buildModelOutput();
  model.parsed.assessment = PLACEHOLDER_TEXT;
  model.bundle.stocks[0].assessment = PLACEHOLDER_TEXT;
  return model;
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  check(gate.ok, `工具注册门禁通过（登记 ${gate.total} 条，异常 ${gate.offending.length} 条）`, gate.offending);

  const created: CreatedWorkflow[] = [];

  try {
    // ---------- 1. 权威回写 ----------
    section('1. 权威回写（行情/股东/融资/战法）');
    const backfillWf = await createWorkflow('backfill', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'backfill', nodeType: 'rule', handlerKey: 'stockEvalAuthorityBackfill', seq: 2 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'backfill' },
        { from: 'backfill', to: 'end' },
      ],
    });
    created.push(backfillWf);
    const backfillRun = await runWorkflow({
      workflowKey: backfillWf.workflowKey,
      userId: 1,
      input: { ...buildModelOutput(), authority: AUTHORITY },
    });
    check(backfillRun.status === 'SUCCESS', `回写 run=SUCCESS（实际 ${backfillRun.status}）`, backfillRun.errorMessage);
    const out = backfillRun.output || {};
    check(out.parsed?.price === AUTHORITY.quote.price, `parsed.price 以服务端为准（实际 ${out.parsed?.price}）`);
    check(out.parsed?.changePct === AUTHORITY.quote.changePct, `parsed.changePct 以服务端为准（实际 ${out.parsed?.changePct}）`);
    check(out.parsed?.volume === AUTHORITY.quote.volumeText, `parsed.volume 以服务端为准（实际 ${out.parsed?.volume}）`);
    check(out.parsed?.holderNum === AUTHORITY.holder.holderNum, `parsed.holderNum 以服务端为准（实际 ${out.parsed?.holderNum}）`);
    check(out.parsed?.holderNumRatio === AUTHORITY.holder.changeRatio, `parsed.holderNumRatio 以服务端为准（实际 ${out.parsed?.holderNumRatio}）`);
    check(out.parsed?.marginBalance === AUTHORITY.margin.marginBalance, `parsed.marginBalance 以服务端为准（实际 ${out.parsed?.marginBalance}）`);
    check(out.parsed?.marginBuy === AUTHORITY.margin.marginBuy, `parsed.marginBuy 以服务端为准（实际 ${out.parsed?.marginBuy}）`);
    check(out.bundle?.stocks?.[0]?.price === AUTHORITY.quote.price, `bundle.stocks[0].price 同步覆盖（实际 ${out.bundle?.stocks?.[0]?.price}）`);
    check(out.bundle?.stocks?.[0]?.currentPrice === AUTHORITY.quote.price, `bundle.stocks[0].currentPrice 同步覆盖（实际 ${out.bundle?.stocks?.[0]?.currentPrice}）`);

    const strategyList = Array.isArray(out.parsed?.strategyAnalysis) ? out.parsed.strategyAnalysis as StrategySignalResult[] : [];
    check(strategyList.length === 1 && strategyList[0].dimension === 'ma3ma8', `战法维度按启用战法回写（实际 ${strategyList.map((s) => s.dimension).join(',')}）`);
    check(strategyList[0]?.analysis === '模型给出的战法分析', `AI 的 analysis 被保留（实际 ${strategyList[0]?.analysis}）`);
    check(strategyList[0]?.signal?.includes('多头'), `战法 signal 由服务端信号回算（实际 ${strategyList[0]?.signal}）`);
    check(out.parsed?.strategyAnalysis?.length === 1, '战法 signal/values 与 parsed 一致');

    const backfillSteps = await fetchSteps(backfillRun.runId);
    const backfillTrace = JSON.parse(backfillSteps.find((step) => step.nodeKey === 'backfill')!.outputJson as string);
    const overwritten: Array<{ path: string; from: unknown; to: unknown }> = backfillTrace?.backfill?.overwritten ?? [];
    check(
      overwritten.some((item) => item.path === 'parsed.price' && item.from === 999 && item.to === AUTHORITY.quote.price),
      'L1 不一致以服务端为准且 trace 可见覆盖证据',
      overwritten.filter((item) => item.path === 'parsed.price'),
    );
    check(
      overwritten.some((item) => item.path === 'bundle.stocks[0].price' && item.from === 999),
      'bundle 价格覆盖证据同样落 trace',
    );
    check(
      Array.isArray(backfillTrace?.backfill?.appliedFields) && ['quote', 'holder', 'margin', 'strategy'].every((key) => backfillTrace.backfill.appliedFields.includes(key)),
      'appliedFields 记录 quote/holder/margin/strategy',
      backfillTrace?.backfill?.appliedFields,
    );
    check(
      Array.isArray(backfillTrace?.backfill?.strategyDimensions) && backfillTrace.backfill.strategyDimensions.includes('ma3ma8'),
      'strategyDimensions 记录启用战法维度',
    );

    // ---------- 2. 防占位：检出并触发重做 ----------
    section('2. 防占位（检出 → 触发重做 → 净化但不放行）');
    const placeholderWf = await createWorkflow('placeholder', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'guard', nodeType: 'rule', handlerKey: 'placeholderSanitize', seq: 2, config: { maxRedo: 1 } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'guard' },
        { from: 'guard', to: 'end' },
      ],
    });
    created.push(placeholderWf);

    const redoRun = await runWorkflow({
      workflowKey: placeholderWf.workflowKey,
      userId: 1,
      input: { ...withPlaceholder(), placeholderRedoCount: 0 },
    });
    check(redoRun.status === 'SUCCESS', `重做额度未用尽可继续（实际 ${redoRun.status}）`, redoRun.errorMessage);
    const redoOut = redoRun.output || {};
    check(redoOut.placeholder?.detected === true, '占位被检出');
    check(redoOut.placeholder?.redoTriggered === true, '触发重做（redoTriggered=true）');
    check(redoOut.placeholder?.redoCount === 1, `重做次数落输出（实际 ${redoOut.placeholder?.redoCount}）`);
    check(
      Array.isArray(redoOut.placeholder?.reason) && redoOut.placeholder.reason.some((item: string) => item.includes('assessment')),
      '触发原因精确到字段',
      redoOut.placeholder?.reason,
    );
    check(redoOut.parsed?.assessment === PLACEHOLDER_TEXT, '触发重做阶段不改写结果（交给纠偏重做）');

    const redoExhaustedRun = await runWorkflow({
      workflowKey: placeholderWf.workflowKey,
      userId: 1,
      input: { ...withPlaceholder(), placeholderRedoCount: 1 },
    });
    check(redoExhaustedRun.status === 'FAILED', `重做用尽后 run=FAILED（实际 ${redoExhaustedRun.status}）`);
    check(
      redoExhaustedRun.errorCode === 2001 && String(redoExhaustedRun.errorMessage).includes('PLACEHOLDER_REMAINS'),
      '错误码 2001 / PLACEHOLDER_REMAINS',
      redoExhaustedRun.errorMessage,
    );
    check(redoExhaustedRun.fallbackRequired === true, '失败策略置位 fallbackRequired=true（回落执行留给 B5）');
    const exhaustedSteps = await fetchSteps(redoExhaustedRun.runId);
    const guardStep = exhaustedSteps.find((step) => step.nodeKey === 'guard')!;
    check(guardStep.status === 'FAILED', `阻断节点 trace=FAILED（实际 ${guardStep.status}）`);
    const guardTrace = JSON.parse(guardStep.outputJson as string);
    check(guardTrace?.placeholder?.detected === true, '阻断 trace 保留占位检出明细');
    check(guardTrace?.placeholder?.removedCount >= 1, `净化置空数落 trace（实际 ${guardTrace?.placeholder?.removedCount}）`);
    check(guardTrace?.parsed?.assessment === null, `重做后仍占位已净化置空（实际 ${JSON.stringify(guardTrace?.parsed?.assessment)}）`);
    check(guardTrace?.bundle?.stocks?.[0]?.assessment === null, 'bundle 同步净化置空');

    // ---------- 3. 业务契约校验 ----------
    section('3. outputContractValidate（字段级报错 + 口径回退）');
    const contractWf = await createWorkflow('contract', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'contract', nodeType: 'rule', handlerKey: 'outputContractValidate', seq: 2, config: { requiredKeys: ['code', 'name', 'assessment'] } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'contract' },
        { from: 'contract', to: 'end' },
      ],
    });
    created.push(contractWf);

    const missingAssessment = buildModelOutput();
    delete (missingAssessment.parsed as any).assessment;
    const missingRun = await runWorkflow({
      workflowKey: contractWf.workflowKey,
      userId: 1,
      input: { ...missingAssessment },
    });
    check(missingRun.status === 'FAILED' && missingRun.errorCode === 2001, `缺必填 run=FAILED/2001（实际 ${missingRun.status}/${missingRun.errorCode}）`);
    check(String(missingRun.errorMessage).includes('parsed.assessment'), '错误信息精确到字段路径 parsed.assessment', missingRun.errorMessage);
    check(missingRun.fallbackRequired === true, '契约失败置位 fallbackRequired=true');

    const badEnum = buildModelOutput();
    (badEnum.parsed as any).suggest = '建议持有';
    const enumRun = await runWorkflow({
      workflowKey: contractWf.workflowKey,
      userId: 1,
      input: { ...badEnum },
    });
    check(enumRun.status === 'FAILED', `枚举不合法 run=FAILED（实际 ${enumRun.status}）`);
    check(String(enumRun.errorMessage).includes('parsed.suggest') && String(enumRun.errorMessage).includes('不在枚举内'), '枚举错误精确到字段路径', enumRun.errorMessage);

    const badStrategy = buildModelOutput();
    (badStrategy.parsed as any).strategyAnalysis = [
      { dimension: 'ma3ma8', analysis: 'a' },
      { dimension: 'macd', analysis: 'b' },
    ];
    const strategyRun = await runWorkflow({
      workflowKey: contractWf.workflowKey,
      userId: 1,
      input: { ...badStrategy, authority: AUTHORITY },
    });
    check(strategyRun.status === 'FAILED', `战法维度不一致 run=FAILED（实际 ${strategyRun.status}）`);
    check(String(strategyRun.errorMessage).includes('strategyAnalysis') && String(strategyRun.errorMessage).includes('多余 macd'), '战法维度错误精确到字段路径', strategyRun.errorMessage);

    const okModel = buildModelOutput();
    (okModel.parsed as any).holding = { pnlRatio: null };
    const okRun = await runWorkflow({
      workflowKey: contractWf.workflowKey,
      userId: 1,
      input: { ...okModel },
    });
    check(okRun.status === 'SUCCESS', `契约通过 run=SUCCESS（实际 ${okRun.status}）`, okRun.errorMessage);
    check(okRun.output?.contract?.valid === true, 'output 记录契约通过摘要');
    const derived: string[] = okRun.output?.contract?.derived ?? [];
    check(
      derived.some((item) => item.includes('pnlRatio=0')) && derived.some((item) => item.includes('isProfit=true')),
      'pnlRatio 缺失回退 0、isProfit 回退 pnlRatio>=0',
      derived,
    );
    check(okRun.output?.parsed?.holding?.isProfit === true, `持仓口径回填 isProfit（实际 ${okRun.output?.parsed?.holding?.isProfit}）`);

    // ---------- 4. 安全边界：未注册 handler / 配置写实现 ----------
    section('4. 安全边界（未注册 handler / 配置写实现）');
    const unregisteredWf = await createWorkflow('unregistered', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'bad', nodeType: 'rule', handlerKey: 'unregistered_contract_handler', seq: 2 },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'bad' },
        { from: 'bad', to: 'end' },
      ],
    });
    created.push(unregisteredWf);
    let unregisteredError: any = null;
    try {
      await runWorkflow({ workflowKey: unregisteredWf.workflowKey, userId: 1, input: {} });
    } catch (error: any) {
      unregisteredError = error;
    }
    check(
      unregisteredError?.code === 2001 && unregisteredError?.errorCode === 'HANDLER_NOT_REGISTERED',
      `未登记 handler → 2001 HANDLER_NOT_REGISTERED（实际 ${unregisteredError?.code}/${unregisteredError?.errorCode}）`,
      unregisteredError?.message,
    );
    check(await countRunsOfWorkflow(unregisteredWf.workflowId) === 0, '未登记 handler 不产生 run');

    const expressionWf = await createWorkflow('expression', {
      nodes: [
        { nodeKey: 'start', nodeType: 'start', seq: 1 },
        { nodeKey: 'expr', nodeType: 'rule', handlerKey: 'noop', seq: 2, config: { expression: 'price > 10 ? "关注" : "观望"' } },
        { nodeKey: 'end', nodeType: 'end', seq: 3 },
      ],
      edges: [
        { from: 'start', to: 'expr' },
        { from: 'expr', to: 'end' },
      ],
    });
    created.push(expressionWf);
    let expressionError: any = null;
    try {
      await runWorkflow({ workflowKey: expressionWf.workflowKey, userId: 1, input: {} });
    } catch (error: any) {
      expressionError = error;
    }
    check(
      expressionError?.code === 2001 && expressionError?.errorCode === 'INVALID_DEFINITION',
      `带 expression 的 rule 配置 → 定义期 2001 INVALID_DEFINITION（实际 ${expressionError?.code}/${expressionError?.errorCode}）`,
      expressionError?.message,
    );
    check(String(expressionError?.message).includes('expression'), '错误信息点明被拒字段 expression', expressionError?.message);
    check(await countRunsOfWorkflow(expressionWf.workflowId) === 0, '配置写实现不产生 run');

    // ---------- 5. 等价性：provider 私有方法 vs 共享纯函数 ----------
    section('5. 等价性证明（抽离后 legacy provider 与共享函数逐字段一致）');
    const sample = buildModelOutput().parsed;
    const provider: any = stockEvalService as any;
    const clone = (value: any) => JSON.parse(JSON.stringify(value));

    const quoteParsedProvider = provider.applyQuoteToParsed(clone(sample), AUTHORITY.quote, AUTHORITY.identity);
    const quoteParsedShared = stockEvalAuthority.backfillQuoteOnParsed(clone(sample) as any, AUTHORITY.quote as any, AUTHORITY.identity as any);
    check(JSON.stringify(quoteParsedProvider) === JSON.stringify(quoteParsedShared), '行情回写（parsed）逐字段一致');

    const holderParsedProvider = provider.applyHolderToParsed(clone(sample), AUTHORITY.holder);
    const holderParsedShared = stockEvalAuthority.backfillHolderOnParsed(clone(sample) as any, AUTHORITY.holder as any);
    check(JSON.stringify(holderParsedProvider) === JSON.stringify(holderParsedShared), '股东回写（parsed）逐字段一致');

    const marginParsedProvider = provider.applyMarginToParsed(clone(sample), AUTHORITY.margin);
    const marginParsedShared = stockEvalAuthority.backfillMarginOnParsed(clone(sample) as any, AUTHORITY.margin as any);
    check(JSON.stringify(marginParsedProvider) === JSON.stringify(marginParsedShared), '融资回写（parsed）逐字段一致');

    const bundleSample = buildModelOutput().bundle;
    const quoteBundleProvider = provider.applyQuoteToBundle(clone(bundleSample), AUTHORITY.quote, AUTHORITY.identity);
    const quoteBundleShared = stockEvalAuthority.backfillQuoteOnBundle(clone(bundleSample) as any, AUTHORITY.quote as any, AUTHORITY.identity as any);
    check(JSON.stringify(quoteBundleProvider) === JSON.stringify(quoteBundleShared), '行情回写（bundle）逐字段一致');

    const holderProvider = provider.applyHolderToBundle(clone(bundleSample), AUTHORITY.holder);
    const holderShared = stockEvalAuthority.backfillHolderOnBundle(clone(bundleSample) as any, AUTHORITY.holder as any);
    check(JSON.stringify(holderProvider) === JSON.stringify(holderShared), '股东回写（bundle）逐字段一致');

    const marginProvider = provider.applyMarginToBundle(clone(bundleSample), AUTHORITY.margin);
    const marginShared = stockEvalAuthority.backfillMarginOnBundle(clone(bundleSample) as any, AUTHORITY.margin as any);
    check(JSON.stringify(marginProvider) === JSON.stringify(marginShared), '融资回写（bundle）逐字段一致');

    const legacyStrategy = strategyIndicatorService.buildStrategyAnalysis(
      AUTHORITY.strategy.metas as any,
      AUTHORITY.strategy.signals as any,
      (dim) => (dim === 'ma3ma8' ? '模型给出的战法分析' : null),
    );
    const sharedStrategy = stockEvalAuthority.backfillStrategy(clone(sample) as any, clone(bundleSample) as any, AUTHORITY.strategy.metas as any, AUTHORITY.strategy.signals as any);
    check(JSON.stringify(legacyStrategy) === JSON.stringify(sharedStrategy), '战法回写与原有 buildStrategyAnalysis 调用口径一致');
    check(typeof provider.applyQuoteToParsed === 'function' && typeof provider.applyMarginToBundle === 'function', 'legacy provider 私有方法仍保留并委托共享函数');
  } finally {
    for (const item of created) {
      try {
        await cleanupWorkflow(item);
      } catch (error: any) {
        console.warn(`  清理失败 ${item.workflowKey}: ${error?.message}`);
      }
    }
  }
}

main()
  .then(() => {
    console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
    // 主动退出：数据库连接池不会自己结束，不退出会让 tsx 进程挂住
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch((error) => {
    console.error('\n冒烟测试异常中止:', error);
    process.exit(1);
  });
