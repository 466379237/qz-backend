/**
 * M2-A 写节点能力验证（后端）
 *
 * 覆盖五件事：
 *   1) 影子真拦截：shadowMode=1 时业务表 0 变化，step 落完整 would_write 提案；
 *   2) 非影子真写入：行数 +N，字段值可核对；
 *   3) 幂等：同 run 重跑/重试（账本命中）+ 同 idemKey 重放（引擎幂等），行数都不变；
 *   4) 并发：同 idemKey 并发两个，只有一个生效；
 *   5) 失败回退：事务内第三行 DB 报错 → 整笔回滚（用触发器注入真实 DB 失败）。
 *
 * 另含两条边界：写 handler 未声明 writeEffect / 未注册 / config 带非白名单键 都必须被拒。
 *
 * 运行：npx tsx scripts/m2a-write-node.ts
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb, initDatabase } from '../src/config/database.js';
import {
  aiTools,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  aiWorkflowVersions,
  aiWorkflowWriteLedger,
  aiWorkflows,
  stockPool,
  users,
} from '../src/db/schema.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { STOCK_POOL_WRITE_HANDLER } from '../src/modules/ai-workflow/handlers/stockPoolWrite.handler.js';
import { getWriteHandler, WRITE_NODE_HANDLERS } from '../src/modules/ai-workflow/writeRegistry.js';
import { generateUuid } from '../src/utils/uuid.js';

const TAG = 'M2A';
const WRITE_KEY = 'write.stockpool.upsertFromHotspot';
const results: Array<{ name: string; pass: boolean; detail: string }> = [];
const report: Record<string, any> = {};

function check(name: string, pass: boolean, detail: any = '') {
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  results.push({ name, pass, detail: text });
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${text ? `（${text}）` : ''}`);
}

function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

async function createUser(suffix: string) {
  const db = getDb();
  const inserted = await db.insert(users).values({
    uuid: generateUuid(),
    username: `${TAG}_${suffix}_${Date.now()}`,
    passwordHash: 'not-a-real-password',
    displayName: `${TAG} ${suffix}`,
    role: 'ADMIN',
  } as any);
  return Number((inserted as any)?.[0]?.insertId ?? 0);
}

/** 直接落一条 PUBLISHED 工作流（绕过 HTTP，测试只关心引擎行为） */
async function createWorkflow(suffix: string, definition: any) {
  const db = getDb();
  const workflowKey = `${TAG}_${suffix}_${Date.now()}`;
  const definitionText = JSON.stringify(definition);
  const [wf] = await db
    .insert(aiWorkflows)
    .values({
      uuid: generateUuid(),
      workflowKey,
      workflowName: `${TAG} ${suffix}`,
      description: 'M2A 写节点验证用，测试后删除',
      bizScene: 'M2A_WRITE_TEST',
      status: 'PUBLISHED',
      enabled: 0,
    } as any)
    .$returningId();
  const [ver] = await db
    .insert(aiWorkflowVersions)
    .values({
      uuid: generateUuid(),
      workflowId: wf.id,
      versionNo: 1,
      definition,
      definitionHash: sha256(definitionText),
      status: 'PUBLISHED',
      publishedAt: new Date(),
    } as any)
    .$returningId();
  await db.update(aiWorkflows).set({ currentVersionId: ver.id } as any).where(eq(aiWorkflows.id, wf.id));
  return { workflowKey, workflowId: Number(wf.id), versionId: Number(ver.id) };
}

/** 写节点 DAG：start → write → end */
function writeDefinition(extraNode: Record<string, any> = {}) {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      {
        nodeKey: 'write',
        nodeType: 'rule',
        nodeName: '写股池',
        handlerKey: WRITE_KEY,
        seq: 2,
        config: { note: 'M2A 测试写入' },
        writeEffect: true,
        inputs: { items: 'input.items' },
        ...extraNode,
      },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [
      { from: 'start', to: 'write' },
      { from: 'write', to: 'end' },
    ],
  };
}

async function countPool(userId: number) {
  const db = getDb();
  const [row] = await db
    .select({ c: sql<number>`count(*)` })
    .from(stockPool)
    .where(and(eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));
  return Number(row?.c ?? 0);
}

async function countLedger(runId: number) {
  const db = getDb();
  const [row] = await db
    .select({ c: sql<number>`count(*)` })
    .from(aiWorkflowWriteLedger)
    .where(eq(aiWorkflowWriteLedger.runId, runId));
  return Number(row?.c ?? 0);
}

async function totalLedger() {
  const db = getDb();
  const [row] = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowWriteLedger);
  return Number(row?.c ?? 0);
}

async function getStepWrite(runId: number) {
  const db = getDb();
  const [step] = await db
    .select()
    .from(aiWorkflowStepRuns)
    .where(and(eq(aiWorkflowStepRuns.runId, runId), eq(aiWorkflowStepRuns.nodeKey, 'write')))
    .limit(1);
  return step;
}

async function poolRows(userId: number, codes: string[]) {
  const db = getDb();
  const rows = await db
    .select()
    .from(stockPool)
    .where(and(eq(stockPool.userId, userId), isNull(stockPool.deletedAt)));
  return rows.filter((r) => codes.includes(r.stockCode));
}

function item(code: string, name: string, type = 'STOCK', industry?: string) {
  return { code, name, type, ...(industry ? { industry } : {}) };
}

async function main() {
  await initDatabase();
  const db = getDb();
  const [toolStat] = await db
    .select({
      total: sql<number>`count(*)`,
      writeCount: sql<number>`sum(case when read_only <> 1 then 1 else 0 end)`,
      enabled: sql<number>`sum(case when ai_enabled = 1 then 1 else 0 end)`,
    })
    .from(aiTools);
  report.aiToolsBefore = {
    total: Number(toolStat?.total ?? 0),
    notReadOnly: Number(toolStat?.writeCount ?? 0),
    enabled: Number(toolStat?.enabled ?? 0),
  };

  const ledgerBefore = await totalLedger();
  const [runCountBefore] = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns);

  console.log('\n===== 0. 基线 =====');
  console.log(`  ai_tools: 登记 ${report.aiToolsBefore.total} 条 / 非只读 ${report.aiToolsBefore.notReadOnly} 条 / 开放 ${report.aiToolsBefore.enabled} 条`);
  console.log(`  ai_workflow_write_ledger 行数=${ledgerBefore}；ai_workflow_runs=${Number(runCountBefore?.c ?? 0)}`);
  check('写注册表只有 1 个入口且与 ai_tools 无交集', Object.keys(WRITE_NODE_HANDLERS).length === 1 && report.aiToolsBefore.notReadOnly === 0,
    Object.keys(WRITE_NODE_HANDLERS).join(','));
  check('handler 可从注册表取回', getWriteHandler(WRITE_KEY) === STOCK_POOL_WRITE_HANDLER);

  const userId = await createUser('pool');
  const workflow = await createWorkflow('pool', writeDefinition());
  report.userId = userId;
  report.workflow = workflow;
  const poolBefore = await countPool(userId);
  check('测试用户初始股池为空', poolBefore === 0, `rows=${poolBefore}`);

  // ---------- 1. 影子：真拦截 ----------
  console.log('\n===== 1. 影子模式（shadowMode=true）=====');
  const shadowItems = [item('600011', '影子甲'), item('600012', '影子乙', 'ETF')];
  const shadowOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: shadowItems },
    idemKey: `${TAG}:shadow:${Date.now()}`,
    shadowMode: true,
  });
  const shadowStep = await getStepWrite(shadowOut.runId);
  // 落盘的是 dispatchNode 的节点输出 { shadowBlocked, wouldWrite: NodeProposal }，
  // 目标表在 proposal.write 里；这里同时兼容直接落 WriteProposal 的历史形态。
  const shadowTrace = shadowStep?.wouldWriteJson ? JSON.parse(String(shadowStep.wouldWriteJson)) : null;
  const wouldWrite = shadowTrace?.wouldWrite ?? shadowTrace;
  const writePlan = wouldWrite?.write ?? wouldWrite;
  const shadowPoolRows = await countPool(userId);
  const shadowLedger = await countLedger(shadowOut.runId);

  check('影子 run 状态 SUCCESS', shadowOut.status === 'SUCCESS', shadowOut.status);
  check('影子：业务表行数 0 变化', shadowPoolRows === 0, `rows=${shadowPoolRows}`);
  check('影子：写账本 0 行', shadowLedger === 0, `ledger=${shadowLedger}`);
  check('影子：step 标记 shadowBlocked', shadowStep?.shadowBlocked === true || String(shadowStep?.shadowBlocked) === '1');
  check('would_write 含目标表/操作/行数',
    writePlan?.targetTable === 'stock_pool' && writePlan?.operation === 'UPSERT' && Number(writePlan?.affectedRows) === 2,
    JSON.stringify({ targetTable: writePlan?.targetTable, operation: writePlan?.operation, affectedRows: writePlan?.affectedRows }));
  check('would_write 含每行关键字段值', Array.isArray(writePlan?.proposedRows) && writePlan.proposedRows.length === 2 &&
    writePlan.proposedRows[0]?.stockCode === '600011' && writePlan.proposedRows[1]?.securityType === 'ETF',
    JSON.stringify(writePlan?.proposedRows));
  report.shadow = { runId: shadowOut.runId, wouldWrite: shadowTrace };

  // ---------- 2. 非影子：真写入 ----------
  console.log('\n===== 2. 正常模式真写入 =====');
  const realItems = [item('600011', '影子甲'), item('600012', '影子乙', 'ETF', '半导体'), item('600013', '实际丙')];
  const idemKey = `${TAG}:real:${Date.now()}`;
  const realOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: realItems },
    idemKey,
  });
  const realStep = await getStepWrite(realOut.runId);
  const realOutput: any = realStep?.outputJson ? JSON.parse(String(realStep.outputJson)) : null;
  const poolAfterReal = await countPool(userId);
  const ledgerAfterReal = await countLedger(realOut.runId);

  check('正常 run 状态 SUCCESS', realOut.status === 'SUCCESS', realOut.status);
  check('业务表行数 +3', poolAfterReal === 3, `rows=${poolAfterReal}`);
  check('写账本 +3', ledgerAfterReal === 3, `ledger=${ledgerAfterReal}`);
  check('节点输出 affectedRows=3 / created=3', Number(realOutput?.affectedRows) === 3 && Number(realOutput?.createdRows) === 3,
    JSON.stringify({ affectedRows: realOutput?.affectedRows, createdRows: realOutput?.createdRows }));

  const written = await poolRows(userId, ['600011', '600012', '600013']);
  const byCode = new Map(written.map((r) => [r.stockCode, r]));
  check('字段值可核对：名称/来源/备注', byCode.get('600011')?.stockName === '影子甲' &&
    byCode.get('600011')?.stockSource === '热点风向' && byCode.get('600011')?.note === 'M2A 测试写入',
    JSON.stringify({ name: byCode.get('600011')?.stockName, source: byCode.get('600011')?.stockSource, note: byCode.get('600011')?.note }));
  check('ETF 类型与行业落到库', byCode.get('600012')?.securityType === 'ETF' && byCode.get('600012')?.industry === '半导体',
    JSON.stringify({ type: byCode.get('600012')?.securityType, industry: byCode.get('600012')?.industry }));
  report.real = { runId: realOut.runId, nodeOutput: realOutput };

  // ---------- 3. 幂等：同 run 重跑 + 同 idemKey 重放 ----------
  console.log('\n===== 3. 幂等（同 run 重跑 / 同 idemKey 重放）=====');
  const node = {
    nodeKey: 'write',
    nodeType: 'rule',
    nodeName: '写股池',
    handlerKey: WRITE_KEY,
    seq: 2,
    config: { note: 'M2A 测试写入' },
    writeEffect: true,
    inputs: { items: 'input.items' },
  } as any;
  const rerun = await STOCK_POOL_WRITE_HANDLER.execute(node, {
    runId: realOut.runId,
    userId,
    nodeKey: 'write',
    resolvedInputs: { items: realItems },
    shadowMode: false,
  } as any);
  const poolAfterRerun = await countPool(userId);
  check('同 run 重跑：全部 REPLAYED', rerun.replayedRows === 3 && rerun.affectedRows === 0,
    JSON.stringify({ replayed: rerun.replayedRows, affected: rerun.affectedRows }));
  check('同 run 重跑：行数不变', poolAfterRerun === 3, `rows=${poolAfterRerun}`);

  const [runBeforeReplay] = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns);
  const replay = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: realItems },
    idemKey,
  });
  const [runAfterReplay] = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns);
  const poolAfterReplay = await countPool(userId);
  check('同 idemKey 重放：idempotentReplay=true', replay.idempotentReplay === true, `runNo=${replay.runNo}`);
  check('同 idemKey 重放：不新建 run', Number(runBeforeReplay?.c) === Number(runAfterReplay?.c),
    `${Number(runBeforeReplay?.c)} → ${Number(runAfterReplay?.c)}`);
  check('同 idemKey 重放：行数不变', poolAfterReplay === 3, `rows=${poolAfterReplay}`);

  // ---------- 4. 并发：同 idemKey ----------
  console.log('\n===== 4. 并发（同 idemKey 同时两个）=====');
  const conItems = [item('600021', '并发甲'), item('600022', '并发乙')];
  const conKey = `${TAG}:con:${Date.now()}`;
  const conResults = await Promise.allSettled([
    runWorkflow({ workflowKey: workflow.workflowKey, userId, triggerType: 'API', input: { items: conItems }, idemKey: conKey }),
    runWorkflow({ workflowKey: workflow.workflowKey, userId, triggerType: 'API', input: { items: conItems }, idemKey: conKey }),
  ]);
  const okList = conResults.filter((r) => r.status === 'fulfilled').map((r: any) => r.value);
  const failList = conResults.filter((r) => r.status === 'rejected').map((r: any) => String(r.reason?.message ?? r.reason));
  const poolAfterCon = await countPool(userId);
  const conCreated = await poolRows(userId, ['600021', '600022']);
  check('并发后业务表只 +2（无重复写）', poolAfterCon === 5 && conCreated.length === 2,
    `rows=${poolAfterCon}, 并发新增=${conCreated.length}`);
  check('并发只有一个真执行，另一个重放或被拒', okList.filter((o) => !o.idempotentReplay).length === 1 || (okList.length === 1 && failList.length === 1),
    JSON.stringify({ fulfilled: okList.map((o) => ({ replay: o.idempotentReplay, status: o.status })), rejected: failList }));
  report.concurrency = { fulfilled: okList.map((o) => ({ runNo: o.runNo, replay: o.idempotentReplay })), rejected: failList };

  // ---------- 5. 失败回退（真实 DB 失败注入） ----------
  console.log('\n===== 5. 失败回退（事务内第三行 DB 报错）=====');
  let triggerCreated = false;
  try {
    // 用触发器在第三行注入真实 DB 错误：前两行已写，第三行抛 SQLSTATE
    await db.execute(sql.raw(`
      CREATE TRIGGER ${TAG.toLowerCase()}_fail_pool BEFORE INSERT ON stock_pool
      FOR EACH ROW BEGIN
        IF NEW.stock_code = '600099' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'M2A injected failure';
        END IF;
      END
    `));
    triggerCreated = true;
  } catch (e: any) {
    console.log(`  触发器注入不可用（${String(e?.message ?? e).slice(0, 120)}），改用无触发器方案`);
  }

  const failItems = [item('600031', '失败甲'), item('600032', '失败乙'), item('600099', '失败丙')];
  let failMessage = '';
  let threw = false;
  let failedRunId: number | null = null;
  let failedStatus = '';
  try {
    // 引擎对节点失败不抛异常，而是把 run 收尾成 FAILED 后返回，两种形态都要接受
    const failOutcome = await runWorkflow({
      workflowKey: workflow.workflowKey,
      userId,
      triggerType: 'API',
      input: { items: failItems },
      idemKey: `${TAG}:fail:${Date.now()}`,
    });
    failedStatus = String(failOutcome.status ?? '');
    failedRunId = failOutcome.runId ?? null;
    if (failedStatus === 'FAILED') failMessage = `runNo=${failOutcome.runNo} status=FAILED`;
  } catch (e: any) {
    threw = true;
    failMessage = String(e?.message ?? e).slice(0, 200);
  }
  const runFailed = threw || failedStatus === 'FAILED';

  const poolAfterFail = await countPool(userId);
  const failedRows = await poolRows(userId, ['600031', '600032']);
  // 账本回滚证据：按失败 run 统计；拿不到 runId 时退化成按 writeKey 扫
  const failLedger = failedRunId !== null
    ? await countLedger(failedRunId)
    : Number((await db
      .select({ c: sql<number>`count(*)` })
      .from(aiWorkflowWriteLedger)
      .where(sql`${aiWorkflowWriteLedger.writeKey} in ('600031','600032')`))[0]?.c ?? 0);
  report.failure = { triggerCreated, threw, runFailed, status: failedStatus, message: failMessage, poolRows: poolAfterFail, partialRows: failedRows.length, ledger: failLedger };

  if (triggerCreated) {
    check('注入失败：run 以 FAILED 收尾（返回 FAILED 或抛错）', runFailed, failMessage);
    check('注入失败：前两行被整笔回滚（0 行残留）', poolAfterFail === 5 && failedRows.length === 0,
      `rows=${poolAfterFail}, 残留=${failedRows.length}`);
    check('注入失败：账本同步回滚', failLedger === 0, `ledger=${failLedger}`);
  } else {
    check('注入失败：run 以 FAILED 收尾（返回 FAILED 或抛错）', runFailed, failMessage);
    check('注入失败：无部分写入', poolAfterFail === 5, `rows=${poolAfterFail}`);
  }
  if (triggerCreated) {
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${TAG.toLowerCase()}_fail_pool`));
  }

  // ---------- 6. 定义期边界 ----------
  console.log('\n===== 6. 定义期边界 =====');
  const noWriteEffect = await createWorkflow('noeffect', writeDefinition({ writeEffect: false }));
  let guard1 = '';
  try {
    await runWorkflow({ workflowKey: noWriteEffect.workflowKey, userId, triggerType: 'API', input: { items: [item('600041', '边界甲')] } });
  } catch (e: any) {
    guard1 = String(e?.message ?? e);
  }
  check('写 handler 未声明 writeEffect → 拒绝', guard1.includes('writeEffect') || guard1.includes('写节点'), guard1.slice(0, 120));

  const unknownHandler = await createWorkflow('unknown', writeDefinition({ handlerKey: 'write.evil.dropTable' }));
  let guard2 = '';
  try {
    await runWorkflow({ workflowKey: unknownHandler.workflowKey, userId, triggerType: 'API', input: { items: [item('600042', '边界乙')] } });
  } catch (e: any) {
    guard2 = String(e?.message ?? e);
  }
  check('未注册写 handler → 拒绝', guard2.includes('未注册'), guard2.slice(0, 120));

  const forbiddenConfig = await createWorkflow('badconf', writeDefinition({ config: { note: 'x', table: 'users' } }));
  let guard3 = '';
  try {
    await runWorkflow({ workflowKey: forbiddenConfig.workflowKey, userId, triggerType: 'API', input: { items: [item('600043', '边界丙')] } });
  } catch (e: any) {
    guard3 = String(e?.message ?? e);
  }
  check('config 传表名 → 拒绝', guard3.includes('table') || guard3.includes('白名单') || guard3.includes('禁用'), guard3.slice(0, 160));

  const otherUser = await createUser('scoped');
  const otherRows = await countPool(otherUser);
  check('写入严格按 userId 隔离', otherRows === 0, `otherUser rows=${otherRows}`);

  // ---------- 7. 收尾：清理 + 基线还原 ----------
  console.log('\n===== 7. 清理与基线 =====');
  const testWorkflowIds = [workflow.workflowId, noWriteEffect.workflowId, unknownHandler.workflowId, forbiddenConfig.workflowId];
  const testRunRows = await db
    .select({ id: aiWorkflowRuns.id })
    .from(aiWorkflowRuns)
    .where(sql`${aiWorkflowRuns.workflowId} in (${sql.join(testWorkflowIds.map((id) => sql`${id}`), sql`, `)})`);
  const runIds = testRunRows.map((r) => Number(r.id));

  if (runIds.length) {
    await db.delete(aiWorkflowStepRuns).where(sql`${aiWorkflowStepRuns.runId} in (${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})`);
    await db.delete(aiWorkflowWriteLedger).where(sql`${aiWorkflowWriteLedger.runId} in (${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})`);
    await db.delete(aiWorkflowRuns).where(sql`${aiWorkflowRuns.id} in (${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})`);
  }
  await db.delete(aiWorkflowVersions).where(sql`${aiWorkflowVersions.workflowId} in (${sql.join(testWorkflowIds.map((id) => sql`${id}`), sql`, `)})`);
  await db.delete(aiWorkflows).where(sql`${aiWorkflows.id} in (${sql.join(testWorkflowIds.map((id) => sql`${id}`), sql`, `)})`);
  await db.delete(stockPool).where(sql`${stockPool.userId} in (${userId}, ${otherUser})`);
  await db.delete(users).where(sql`${users.id} in (${userId}, ${otherUser})`);

  const ledgerAfter = await totalLedger();
  const [runCountAfter] = await db.select({ c: sql<number>`count(*)` }).from(aiWorkflowRuns);
  const [toolStatAfter] = await db
    .select({
      total: sql<number>`count(*)`,
      notReadOnly: sql<number>`sum(case when read_only <> 1 then 1 else 0 end)`,
    })
    .from(aiTools);
  report.baseline = {
    ledgerBefore,
    ledgerAfter,
    runsBefore: Number(runCountBefore?.c ?? 0),
    runsAfter: Number(runCountAfter?.c ?? 0),
    aiTools: { total: Number(toolStatAfter?.total ?? 0), notReadOnly: Number(toolStatAfter?.notReadOnly ?? 0) },
  };
  check('写账本回到基线', ledgerAfter === ledgerBefore, `${ledgerBefore} → ${ledgerAfter}`);
  check('run 表回到基线', Number(runCountAfter?.c) === Number(runCountBefore?.c), `${Number(runCountBefore?.c)} → ${Number(runCountAfter?.c)}`);
  check('ai_tools 仍是 12 条且全部只读', Number(toolStatAfter?.total) === 12 && Number(toolStatAfter?.notReadOnly) === 0,
    `${Number(toolStatAfter?.total)} / 非只读 ${Number(toolStatAfter?.notReadOnly)}`);

  const pass = results.filter((r) => r.pass).length;
  const fail = results.length - pass;
  console.log(`\n===== 汇总: PASS ${pass} / FAIL ${fail} =====`);
  report.results = results;
  report.summary = { pass, fail };
  const out = process.env.M2A_REPORT_OUT;
  if (out) writeFileSync(out, JSON.stringify(report, null, 2), 'utf-8');
  if (fail > 0) process.exitCode = 1;
}

main().catch(async (e) => {
  console.error('M2A 验证脚本异常:', e);
  process.exitCode = 1;
  try {
    const db = getDb();
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${TAG.toLowerCase()}_fail_pool`));
  } catch {
    // 忽略清理异常
  }
});
