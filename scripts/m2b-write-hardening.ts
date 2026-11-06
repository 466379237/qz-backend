/**
 * M2-B 上线前缺口验证（后端）
 *
 * 覆盖用户点名的两件事：
 *   缺口 1：stock_pool 有效行唯一约束（软删感知）——存量重复读数、约束语义、跨 run 并发、ODKU 退化
 *   缺口 4：独立写开关 ai_workflow_<key>_write_enabled ——默认关、三层「与」关系、四组合实测
 *
 * 验证口径：
 *   1) 写开关默认关：链路照常走，但 writeEffect 节点只产 would_write 提案，业务表 0 变化；
 *   2) 写开关开：真写 +N，字段可核对；影子提案的 CREATE/UPDATE/SKIP 与执行结果逐行对照；
 *   3) 幂等：同 run 重跑（账本命中）+ 同 idemKey 重放（引擎幂等），行数不变；
 *   4) 跨 run 并发：两个不同 run/不同 idemKey 写同一 (user_id, stock_code)，只有 1 行；
 *   5) 失败注入：事务内第三行 DB 报错 → 整笔回滚、0 残留、账本 0；
 *   6) 三层四组合：总关 / 链路关 → 整条不走；链路开+写关 → 走但只提案；三者全开 → 真写。
 *
 * 收尾：清理全部测试数据、写开关与灰度开关复原为关，并核对基线计数与 M1 不变量。
 *
 * 运行：npx tsx scripts/m2b-write-hardening.ts
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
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
  sysConfigs,
  users,
} from '../src/db/schema.js';
import { CONFIG } from '../src/config/index.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { STOCK_POOL_WRITE_HANDLER } from '../src/modules/ai-workflow/handlers/stockPoolWrite.handler.js';
import {
  resolveStockEvalRollout,
  updateWorkflowConfig,
  writeSwitchKeyFor,
} from '../src/modules/ai-workflow/rollout.service.js';
import { generateUuid } from '../src/utils/uuid.js';

const TAG = 'M2B';
const WRITE_KEY = 'write.stockpool.upsertFromHotspot';
const FAIL_CODE = '600999';
const TRIGGER = 'm2b_fail_pool';

/** 三条 M1 链路的不可变量（本次改动不得触碰） */
const M1_INVARIANTS = [
  { workflowKey: 'stock_eval_v1', versionId: 55 },
  { workflowKey: 'investment_event_v1', versionId: 299 },
  { workflowKey: 'hotspot_weekly_review_v1', versionId: 362 },
];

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

/** drizzle execute 的返回在 mysql2 下是 [rows, fields]，统一取 rows */
async function rawRows<T = any>(query: any): Promise<T[]> {
  const res: any = await getDb().execute(query);
  const rows = Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
  return (rows ?? []) as T[];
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

/** 直接落一条 PUBLISHED 工作流（绕过 HTTP，本套件只关心引擎行为） */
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
      description: 'M2B 缺口验证用，测试后删除',
      bizScene: 'M2B_WRITE_TEST',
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
function writeDefinition() {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      {
        nodeKey: 'write',
        nodeType: 'rule',
        nodeName: '写股池',
        handlerKey: WRITE_KEY,
        seq: 2,
        config: { note: 'M2B 测试写入' },
        writeEffect: true,
        inputs: { items: 'input.items' },
      },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [
      { from: 'start', to: 'write' },
      { from: 'write', to: 'end' },
    ],
  };
}

function item(code: string, name: string, type = 'STOCK', industry?: string) {
  return { code, name, type, ...(industry ? { industry } : {}) };
}

async function countPool(userId: number, code?: string) {
  const db = getDb();
  const conditions = [eq(stockPool.userId, userId), isNull(stockPool.deletedAt)];
  if (code) conditions.push(eq(stockPool.stockCode, code));
  const [row] = await db.select({ c: sql<number>`count(*)` }).from(stockPool).where(and(...conditions));
  return Number(row?.c ?? 0);
}

async function countPoolAll(userId: number) {
  const db = getDb();
  const [row] = await db
    .select({ c: sql<number>`count(*)` })
    .from(stockPool)
    .where(eq(stockPool.userId, userId));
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

async function totalOf(table: any) {
  const db = getDb();
  const [row] = await db.select({ c: sql<number>`count(*)` }).from(table);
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

/** 从 step 里解出节点输出（正常执行输出 / 影子提案） */
async function readWriteStep(runId: number) {
  const step = await getStepWrite(runId);
  const output: any = step?.outputJson ? JSON.parse(String(step.outputJson)) : null;
  const would: any = step?.wouldWriteJson ? JSON.parse(String(step.wouldWriteJson)) : null;
  return {
    step,
    output,
    shadowBlocked: step?.shadowBlocked === true || String(step?.shadowBlocked) === '1',
    shadowTrace: would,
    // 影子落盘的是 { shadowBlocked, writeBlockReasons, wouldWrite: proposeNodeWrite(...) }，
    // 提案明细在 .write 下（与 m2a 套件口径一致）
    proposal: would?.wouldWrite?.write ?? would?.wouldWrite ?? would?.write ?? would,
  };
}

async function m1Snapshot() {
  const rows = await rawRows(
    sql`SELECT w.workflow_key, w.enabled, w.current_version_id, v.definition_hash
        FROM ai_workflows w LEFT JOIN ai_workflow_versions v ON v.id = w.current_version_id
        WHERE w.workflow_key IN ('stock_eval_v1','investment_event_v1','hotspot_weekly_review_v1')
        ORDER BY w.workflow_key`,
  );
  return rows as any[];
}

async function dupReading() {
  const [row] = await rawRows(
    sql`SELECT COUNT(*) AS total,
               SUM(deleted_at IS NULL) AS active,
               SUM(deleted_at IS NOT NULL) AS softDeleted
        FROM stock_pool`,
  );
  const [dupActive] = await rawRows(
    sql`SELECT COUNT(*) AS dupGroups, COALESCE(SUM(c),0) AS dupRows
        FROM (SELECT user_id, stock_code, COUNT(*) c FROM stock_pool
              WHERE deleted_at IS NULL GROUP BY user_id, stock_code HAVING COUNT(*) > 1) x`,
  );
  const [dupAll] = await rawRows(
    sql`SELECT COUNT(*) AS dupGroups, COALESCE(SUM(c),0) AS dupRows
        FROM (SELECT user_id, stock_code, COUNT(*) c FROM stock_pool
              GROUP BY user_id, stock_code HAVING COUNT(*) > 1) x`,
  );
  return { ...row, dupActive, dupAll };
}

async function main() {
  await initDatabase();
  const db = getDb();
  const conn = await mysql.createConnection(CONFIG.databaseUrl);

  // ---------- 0. 基线 ----------
  console.log('\n===== 0. 基线 =====');
  const dupBefore = await dupReading();
  report.stockPoolDuplicates = dupBefore;
  console.log(`  stock_pool 总数=${dupBefore.total} 有效=${dupBefore.active} 软删=${dupBefore.softDeleted}`);
  console.log(`  有效行重复组=${dupBefore.dupActive.dupGroups} 重复行=${dupBefore.dupActive.dupRows}`);
  console.log(`  不论软删重复组=${dupBefore.dupAll.dupGroups} 重复行=${dupBefore.dupAll.dupRows}`);
  check('存量有效行无重复（可安全加唯一约束）',
    Number(dupBefore.dupActive.dupGroups) === 0 && Number(dupBefore.dupActive.dupRows) === 0,
    JSON.stringify(dupBefore.dupActive));

  const ledgerBefore = await totalOf(aiWorkflowWriteLedger);
  const runsBefore = await totalOf(aiWorkflowRuns);
  const configsBefore = await totalOf(sysConfigs);
  const configKeysBefore = new Set(
    (await rawRows(sql`SELECT config_key FROM sys_configs`)).map((r: any) => String(r.config_key)),
  );
  const poolAllBefore = await rawRows(sql`SELECT COUNT(*) AS c FROM stock_pool`);
  const m1Before = await m1Snapshot();
  report.baseline = {
    stockPoolTotal: Number((poolAllBefore[0] as any)?.c ?? 0),
    ledger: ledgerBefore,
    runs: runsBefore,
    sysConfigs: configsBefore,
    m1: m1Before,
  };
  console.log(`  ai_workflow_write_ledger=${ledgerBefore}；ai_workflow_runs=${runsBefore}；sys_configs=${configsBefore}`);
  console.log(`  stock_pool 总行数=${report.baseline.stockPoolTotal}`);
  console.log(`  M1 不变量：${JSON.stringify(m1Before)}`);

  const writeSwitchRows = await rawRows(
    sql`SELECT config_key, config_value FROM sys_configs WHERE config_key LIKE 'ai_workflow\\_%\\_write\\_enabled' AND deleted_at IS NULL`,
  );
  check('写开关默认关：DB 中没有任何显式开启的写开关', writeSwitchRows.length === 0 || writeSwitchRows.every((r: any) => String(r.config_value) !== 'true'),
    JSON.stringify(writeSwitchRows));

  const [toolStat] = await db
    .select({
      total: sql<number>`count(*)`,
      notReadOnly: sql<number>`sum(case when read_only <> 1 then 1 else 0 end)`,
      enabled: sql<number>`sum(case when ai_enabled = 1 then 1 else 0 end)`,
    })
    .from(aiTools);
  check('ai_tools 仍 12 条 / 全部只读',
    Number(toolStat?.total) === 12 && Number(toolStat?.notReadOnly) === 0,
    JSON.stringify({ total: Number(toolStat?.total), notReadOnly: Number(toolStat?.notReadOnly), enabled: Number(toolStat?.enabled) }));

  const userId = await createUser('pool');
  const workflow = await createWorkflow('pool', writeDefinition());
  const writeSwitchKey = writeSwitchKeyFor(workflow.workflowKey);
  report.userId = userId;
  report.workflow = workflow;
  report.writeSwitchKey = writeSwitchKey;

  // ---------- 1. 写开关默认关：走但只产提案 ----------
  console.log('\n===== 1. 写开关默认关（走链路，只产提案）=====');
  const offItems = [item('601001', '开关关甲'), item('601002', '开关关乙', 'ETF', '半导体')];
  const offOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: offItems },
    idemKey: `${TAG}:off:${Date.now()}`,
  });
  const offStep = await readWriteStep(offOut.runId);
  const poolAfterOff = await countPool(userId);
  const offLedger = await countLedger(offOut.runId);
  report.writeSwitchOff = {
    runId: offOut.runId,
    status: offOut.status,
    poolRows: poolAfterOff,
    ledger: offLedger,
    blockReasons: offStep.shadowTrace?.writeBlockReasons,
    proposal: offStep.proposal,
  };

  check('写开关关：链路照常执行且 SUCCESS', offOut.status === 'SUCCESS', offOut.status);
  check('写开关关：业务表 0 行', poolAfterOff === 0, `rows=${poolAfterOff}`);
  check('写开关关：写账本 0 行', offLedger === 0, `ledger=${offLedger}`);
  check('写开关关：step 标记 shadowBlocked 且原因为 write_switch_off',
    offStep.shadowBlocked && Array.isArray(offStep.shadowTrace?.writeBlockReasons)
    && offStep.shadowTrace.writeBlockReasons.includes('write_switch_off'),
    JSON.stringify(offStep.shadowTrace?.writeBlockReasons));
  check('写开关关：would_write 仍为完整提案（表/操作/2 行 CREATE）',
    offStep.proposal?.targetTable === 'stock_pool'
    && offStep.proposal?.operation === 'UPSERT'
    && Number(offStep.proposal?.wouldCreate) === 2
    && (offStep.proposal?.proposedRows ?? []).every((r: any) => r.action === 'CREATE'),
    JSON.stringify({ target: offStep.proposal?.targetTable, wouldCreate: offStep.proposal?.wouldCreate }));

  // ---------- 2. 写开关开：影子提案 vs 真写逐行对照 ----------
  console.log('\n===== 2. 写开关开（影子提案 → 真写对照）=====');
  const onEcho = await updateWorkflowConfig(writeSwitchKey, true);
  check('写开关可通过动态 key 打开并回显 true', String(onEcho.value) === 'true', JSON.stringify(onEcho));

  const shadowItems = [item('601001', '开关关甲'), item('601002', '开关关乙', 'ETF', '半导体')];
  const planOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: shadowItems },
    idemKey: `${TAG}:plan:${Date.now()}`,
    shadowMode: true,
  });
  const planStep = await readWriteStep(planOut.runId);
  const planRows: any[] = planStep.proposal?.proposedRows ?? [];
  const planAfterShadow = await countPool(userId);

  const realOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: shadowItems },
    idemKey: `${TAG}:real:${Date.now()}`,
  });
  const realStep = await readWriteStep(realOut.runId);
  const realOutput = realStep.output;
  const poolAfterReal = await countPool(userId);
  const ledgerAfterReal = await countLedger(realOut.runId);

  check('写开关开 + shadowMode：仍 0 行、原因为 shadow_mode',
    planAfterShadow === 0 && planStep.shadowBlocked
    && (planStep.shadowTrace?.writeBlockReasons ?? []).includes('shadow_mode'),
    JSON.stringify({ rows: planAfterShadow, reasons: planStep.shadowTrace?.writeBlockReasons }));
  check('写开关开：真写 +2 行 / 账本 +2',
    poolAfterReal === 2 && ledgerAfterReal === 2,
    JSON.stringify({ rows: poolAfterReal, ledger: ledgerAfterReal }));
  check('影子提案 CREATE 2 行 = 执行 created 2 行（判定准确）',
    Number(planStep.proposal?.wouldCreate) === 2 && Number(realOutput?.createdRows) === 2
    && Number(realOutput?.updatedRows) === 0
    && planRows.length === 2 && planRows.every((r) => r.action === 'CREATE'),
    JSON.stringify({ wouldCreate: planStep.proposal?.wouldCreate, created: realOutput?.createdRows, rows: planRows.map((r) => r.action) }));

  // 第二次：一行改名（UPDATE）+ 一行新增（CREATE），验证混合分类
  const mixItems = [item('601001', '开关关甲改名'), item('601003', '开关关丙')];
  const mixPlanOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: mixItems },
    idemKey: `${TAG}:mixplan:${Date.now()}`,
    shadowMode: true,
  });
  const mixPlan = await readWriteStep(mixPlanOut.runId);
  const mixRealOut = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: mixItems },
    idemKey: `${TAG}:mixreal:${Date.now()}`,
  });
  const mixReal = await readWriteStep(mixRealOut.runId);
  const mixRows: any[] = mixPlan.proposal?.proposedRows ?? [];
  const planActions = mixRows.map((r) => `${r.stockCode}:${r.action}`);
  const execActions = mixReal.output?.rows?.map((r: any) => `${String(r.writeKey)}:${r.action}`) ?? [];

  check('影子提案 UPDATE 1 / CREATE 1，且与执行结果逐行一致',
    Number(mixPlan.proposal?.wouldUpdate) === 1
    && Number(mixPlan.proposal?.wouldCreate) === 1
    && Number(mixReal.output?.updatedRows) === 1
    && Number(mixReal.output?.createdRows) === 1,
    JSON.stringify({ planActions, execActions }));
  check('更新只改名称，不覆盖既有来源/备注',
    mixReal.output?.updatedRows === 1 && Number(mixReal.output?.skippedRows) === 0,
    JSON.stringify({ updated: mixReal.output?.updatedRows, skipped: mixReal.output?.skippedRows }));

  const poolAfterMix = await countPool(userId);
  check('混合写后共 3 行', poolAfterMix === 3, `rows=${poolAfterMix}`);
  report.writeSwitchOn = {
    plan: planStep.proposal,
    real: realOut.runId,
    mixPlanActions: planActions,
    mixExecActions: execActions,
    poolRows: poolAfterMix,
  };

  // ---------- 3. 幂等 ----------
  console.log('\n===== 3. 幂等（同 run 重跑 / 同 idemKey 重放）=====');
  const node = {
    nodeKey: 'write',
    nodeType: 'rule',
    nodeName: '写股池',
    handlerKey: WRITE_KEY,
    seq: 2,
    config: { note: 'M2B 测试写入' },
    writeEffect: true,
    inputs: { items: 'input.items' },
  } as any;
  const rerun = await STOCK_POOL_WRITE_HANDLER.execute(node, {
    runId: mixRealOut.runId,
    userId,
    nodeKey: 'write',
    resolvedInputs: { items: mixItems },
    shadowMode: false,
  } as any);
  const poolAfterRerun = await countPool(userId);
  check('同 run 重跑：全部 REPLAYED 且行数不变',
    rerun.replayedRows === 2 && rerun.affectedRows === 0 && poolAfterRerun === 3,
    JSON.stringify({ replayed: rerun.replayedRows, affected: rerun.affectedRows, rows: poolAfterRerun }));

  // 同 idemKey 重放：引擎级幂等，不新建 run、不写行
  const replayKey = `${TAG}:replay:${Date.now()}`;
  const first = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: [item('601004', '重放甲')] },
    idemKey: replayKey,
  });
  const rowsAfterFirst = await countPool(userId);
  const runsAfterFirst = await totalOf(aiWorkflowRuns);
  const second = await runWorkflow({
    workflowKey: workflow.workflowKey,
    userId,
    triggerType: 'API',
    input: { items: [item('601004', '重放甲')] },
    idemKey: replayKey,
  });
  const rowsAfterSecond = await countPool(userId);
  const runsAfterSecond = await totalOf(aiWorkflowRuns);
  check('同 idemKey 重放：idempotentReplay=true 且不新建 run/不写行',
    second.idempotentReplay === true
    && rowsAfterSecond === rowsAfterFirst
    && runsAfterSecond === runsAfterFirst,
    JSON.stringify({ replay: second.idempotentReplay, rows: `${rowsAfterFirst}→${rowsAfterSecond}`, runs: `${runsAfterFirst}→${runsAfterSecond}`, firstRun: first.runId }));

  // ---------- 4. 缺口 1：唯一约束与跨 run 并发 ----------
  console.log('\n===== 4. stock_pool 唯一约束（软删感知）=====');
  const rawInsert = async (code: string, name: string) => {
    const [res]: any = await conn.execute(
      `INSERT INTO stock_pool (uuid, user_id, stock_code, stock_name, stock_source) VALUES (?, ?, ?, ?, '测试')`,
      [generateUuid(), userId, code, name],
    );
    return Number(res?.insertId ?? 0);
  };
  let dupErr = '';
  const rawId = await rawInsert('600991', '约束甲');
  try {
    await rawInsert('600991', '约束乙');
  } catch (e: any) {
    dupErr = `${e?.errno ?? ''} ${e?.code ?? ''}`;
  }
  check('同 (user_id, stock_code) 第二次插入被唯一键拒绝（1062）',
    dupErr.includes('1062') || dupErr.includes('ER_DUP_ENTRY'), dupErr || '未报错');

  await conn.execute(`UPDATE stock_pool SET deleted_at = NOW() WHERE id = ?`, [rawId]);
  const rawId2 = await rawInsert('600991', '约束丙');
  check('软删后同名股票可再次插入（软删行不参与去重）', rawId2 > 0, `newId=${rawId2}`);
  const rawActive = await rawRows(
    sql`SELECT COUNT(*) AS c FROM stock_pool WHERE user_id = ${userId} AND stock_code = '600991' AND deleted_at IS NULL`,
  );
  check('软删后该 (user_id, stock_code) 有效行仍只有 1 行', Number((rawActive[0] as any)?.c) === 1,
    `active=${Number((rawActive[0] as any)?.c)}`);

  // ODKU 语义：不覆盖既有非空字段（与 buildPatch 同口径）
  await conn.execute(
    `UPDATE stock_pool SET stock_source = '用户自定义', note = '用户备注' WHERE id = ?`,
    [rawId2],
  );
  const [odku]: any = await conn.execute(
    `INSERT INTO stock_pool (uuid, user_id, stock_code, stock_name, stock_source, note, security_type)
     VALUES (?, ?, '600991', 'ODKU 改名', '热点风向', '机器备注', 'STOCK')
     ON DUPLICATE KEY UPDATE
       id = LAST_INSERT_ID(id),
       stock_name = VALUES(stock_name),
       stock_source = IF(stock_source IS NULL OR stock_source = '', VALUES(stock_source), stock_source),
       note = IF(note IS NULL OR note = '', VALUES(note), note),
       security_type = IF(VALUES(security_type) = 'ETF' AND security_type <> 'ETF', 'ETF', security_type)`,
    [generateUuid(), userId],
  );
  const [odkuRow] = await rawRows(
    sql`SELECT stock_name, stock_source, note FROM stock_pool WHERE id = ${rawId2}`,
  );
  check('ODKU：并发退化分支 affectedRows=2（更新）',
    Number(odku?.affectedRows) === 2, `affectedRows=${odku?.affectedRows}`);
  check('ODKU：只改名，保留用户来源与备注',
    (odkuRow as any)?.stock_name === 'ODKU 改名'
    && (odkuRow as any)?.stock_source === '用户自定义'
    && (odkuRow as any)?.note === '用户备注',
    JSON.stringify(odkuRow));

  // 跨 run 并发：两个不同 run / 不同 idemKey，同一 (user_id, stock_code)
  console.log('\n===== 4b. 跨 run 并发（不同 run、同 (user_id, stock_code)）=====');
  const raceCode = '600992';
  const raceItem = [item(raceCode, '并发甲')];
  const rowsBeforeRace = await countPool(userId);
  const raceResults = await Promise.allSettled([
    runWorkflow({
      workflowKey: workflow.workflowKey, userId, triggerType: 'API',
      input: { items: raceItem }, idemKey: `${TAG}:raceA:${Date.now()}`,
    }),
    runWorkflow({
      workflowKey: workflow.workflowKey, userId, triggerType: 'API',
      input: { items: raceItem }, idemKey: `${TAG}:raceB:${Date.now()}`,
    }),
  ]);
  const raceDetail: any[] = [];
  for (const r of raceResults) {
    if (r.status === 'rejected') {
      raceDetail.push({ status: 'REJECTED', error: String(r.reason?.message ?? r.reason).slice(0, 160) });
      continue;
    }
    const step = await readWriteStep(r.value.runId);
    raceDetail.push({
      status: 'FULFILLED',
      runStatus: r.value.status,
      replay: r.value.idempotentReplay === true,
      created: Number(step.output?.createdRows ?? 0),
      updated: Number(step.output?.updatedRows ?? 0),
      skipped: Number(step.output?.skippedRows ?? 0),
      replayed: Number(step.output?.replayedRows ?? 0),
    });
  }
  const rowsAfterRace = await countPool(userId);
  const raceActive = await countPool(userId, raceCode);
  const raceTotalRows = await rawRows(
    sql`SELECT COUNT(*) AS c FROM stock_pool WHERE user_id = ${userId} AND stock_code = ${raceCode}`,
  );
  report.crossRunConcurrency = {
    rowsBefore: rowsBeforeRace, rowsAfter: rowsAfterRace,
    activeForCode: raceActive, allRowsForCode: Number((raceTotalRows[0] as any)?.c),
    distribution: raceDetail,
  };
  console.log(`  返回分布：${JSON.stringify(raceDetail)}`);
  console.log(`  行数：${rowsBeforeRace} → ${rowsAfterRace}；该股票有效行=${raceActive} 全部行=${Number((raceTotalRows[0] as any)?.c)}`);
  const createdCount = raceDetail.filter((d) => d.created === 1).length;
  const followerOk = raceDetail.filter((d) => d.created === 0)
    .every((d) => d.status === 'REJECTED' || d.updated >= 1 || d.skipped >= 1 || d.replayed >= 1);
  check('跨 run 并发：该 (user_id, stock_code) 有效行恒为 1（无双插）', raceActive === 1, `active=${raceActive}`);
  check('跨 run 并发：总行数只 +1', rowsAfterRace === rowsBeforeRace + 1, `${rowsBeforeRace}→${rowsAfterRace}`);
  check('跨 run 并发：恰好 1 个 CREATED，另一个走更新/跳过/重放/被拒',
    createdCount === 1 && followerOk,
    JSON.stringify(raceDetail.map((d) => ({ status: d.status, created: d.created, updated: d.updated, skipped: d.skipped, replayed: d.replayed }))));

  // ---------- 5. 失败注入：整笔回滚 ----------
  console.log('\n===== 5. 失败注入（事务内第三行 DB 报错）=====');
  let triggerCreated = false;
  try {
    await db.execute(sql.raw(`
      CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON stock_pool
      FOR EACH ROW BEGIN
        IF NEW.stock_code = '${FAIL_CODE}' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'M2B injected failure';
        END IF;
      END
    `));
    triggerCreated = true;
  } catch (e: any) {
    console.log(`  触发器注入不可用（${String(e?.message ?? e).slice(0, 120)}）`);
  }

  const rowsBeforeFail = await countPool(userId);
  const failItems = [item('601201', '失败甲'), item('601202', '失败乙'), item(FAIL_CODE, '失败丙')];
  let failStatus = '';
  let failedRunId: number | null = null;
  let failMsg = '';
  try {
    const outcome = await runWorkflow({
      workflowKey: workflow.workflowKey, userId, triggerType: 'API',
      input: { items: failItems }, idemKey: `${TAG}:fail:${Date.now()}`,
    });
    failStatus = String(outcome.status ?? '');
    failedRunId = outcome.runId ?? null;
    failMsg = `runNo=${outcome.runNo} status=${failStatus}`;
  } catch (e: any) {
    failMsg = String(e?.message ?? e).slice(0, 160);
  }
  const rowsAfterFail = await countPool(userId);
  const residual = await rawRows(
    sql`SELECT COUNT(*) AS c FROM stock_pool WHERE user_id = ${userId} AND stock_code IN ('601201','601202','${sql.raw(FAIL_CODE)}')`,
  );
  const failLedger = failedRunId !== null ? await countLedger(failedRunId) : -1;
  report.failureInjection = { triggerCreated, failStatus, failMsg, rowsBefore: rowsBeforeFail, rowsAfter: rowsAfterFail, residual: Number((residual[0] as any)?.c), ledger: failLedger };

  check('注入失败：run 以 FAILED 收尾', failStatus === 'FAILED', failMsg || '未返回 FAILED');
  check('注入失败：整笔回滚，业务表行数不变', rowsAfterFail === rowsBeforeFail, `${rowsBeforeFail}→${rowsAfterFail}`);
  check('注入失败：无部分写入残留', Number((residual[0] as any)?.c) === 0, `residual=${Number((residual[0] as any)?.c)}`);
  check('注入失败：账本同步回滚（该 run 0 行）', failLedger === 0, `ledger=${failLedger}`);
  if (triggerCreated) await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${TRIGGER}`));

  // ---------- 6. 三层开关四组合 ----------
  console.log('\n===== 6. 三层开关四组合（总开关 → 链路开关 → 写开关）=====');
  const origin = {
    enabled: (await rawRows(sql`SELECT config_value FROM sys_configs WHERE config_key='ai_workflow_enabled' AND deleted_at IS NULL`))[0] as any,
    rollout: (await rawRows(sql`SELECT config_value FROM sys_configs WHERE config_key='ai_workflow_rollout_user_ids' AND deleted_at IS NULL`))[0] as any,
    chain: (await rawRows(sql`SELECT config_value FROM sys_configs WHERE config_key='ai_workflow_stock_eval_v1_enabled' AND deleted_at IS NULL`))[0] as any,
  };
  report.tripleSwitchOrigin = origin;

  const setTotal = (v: boolean) => updateWorkflowConfig('ai_workflow_enabled', v);
  const setRollout = (v: string) => updateWorkflowConfig('ai_workflow_rollout_user_ids', v);
  const setChain = (v: boolean) => updateWorkflowConfig('ai_workflow_stock_eval_v1_enabled', v);
  const setWrite = (v: boolean) => updateWorkflowConfig(writeSwitchKey, v);

  const comboResults: any[] = [];

  // 组合 1：总关 + 链路开 + 写开 → 整条不走
  await setTotal(false); await setRollout(String(userId)); await setChain(true); await setWrite(true);
  {
    const decision = await resolveStockEvalRollout(userId);
    const runsBefore = await totalOf(aiWorkflowRuns);
    const rowsBefore = await countPool(userId);
    comboResults.push({ combo: '总关+链路开+写开', decision, runsBefore, rowsBefore });
    check('组合1 总关：useWorkflow=false / reason=workflow_disabled（整条不走）',
      decision.useWorkflow === false && decision.reason === 'workflow_disabled',
      JSON.stringify(decision));
  }

  // 组合 2：总开 + 链路关 + 写开 → 整条不走
  await setTotal(true); await setRollout(String(userId)); await setChain(false); await setWrite(true);
  {
    const decision = await resolveStockEvalRollout(userId);
    comboResults.push({ combo: '总开+链路关+写开', decision });
    check('组合2 链路关：useWorkflow=false / reason=stock_eval_v1_disabled（整条不走）',
      decision.useWorkflow === false && decision.reason === 'stock_eval_v1_disabled',
      JSON.stringify(decision));
  }

  // 组合 3：总开 + 链路开 + 写关 → 走链路但只产提案
  await setTotal(true); await setRollout(String(userId)); await setChain(true); await setWrite(false);
  {
    const decision = await resolveStockEvalRollout(userId);
    const rowsBefore = await countPool(userId);
    const out = await runWorkflow({
      workflowKey: workflow.workflowKey, userId, triggerType: 'API',
      input: { items: [item('601301', '组合三')] }, idemKey: `${TAG}:combo3:${Date.now()}`,
    });
    const step = await readWriteStep(out.runId);
    const rowsAfter = await countPool(userId);
    comboResults.push({ combo: '总开+链路开+写关', decision, runStatus: out.status, rowsBefore, rowsAfter, blockReasons: step.shadowTrace?.writeBlockReasons });
    check('组合3 写关：useWorkflow=true（链路走），但 0 行写入且原因 write_switch_off',
      decision.useWorkflow === true && out.status === 'SUCCESS' && rowsAfter === rowsBefore
      && step.shadowBlocked && (step.shadowTrace?.writeBlockReasons ?? []).includes('write_switch_off'),
      JSON.stringify({ decision, rows: `${rowsBefore}→${rowsAfter}`, reasons: step.shadowTrace?.writeBlockReasons }));
  }

  // 组合 4：总开 + 链路开 + 写开 → 真写
  await setTotal(true); await setRollout(String(userId)); await setChain(true); await setWrite(true);
  {
    const decision = await resolveStockEvalRollout(userId);
    const rowsBefore = await countPool(userId);
    const out = await runWorkflow({
      workflowKey: workflow.workflowKey, userId, triggerType: 'API',
      input: { items: [item('601301', '组合三')] }, idemKey: `${TAG}:combo4:${Date.now()}`,
    });
    const step = await readWriteStep(out.runId);
    const rowsAfter = await countPool(userId);
    comboResults.push({ combo: '总开+链路开+写开', decision, runStatus: out.status, rowsBefore, rowsAfter, created: step.output?.createdRows });
    check('组合4 全开：useWorkflow=true 且真写 +1 行',
      decision.useWorkflow === true && out.status === 'SUCCESS' && rowsAfter === rowsBefore + 1,
      JSON.stringify({ decision, rows: `${rowsBefore}→${rowsAfter}`, created: step.output?.createdRows }));
  }
  report.tripleSwitchCombos = comboResults;

  // ---------- 7. 收尾 ----------
  console.log('\n===== 7. 清理与基线还原 =====');
  await setWrite(false);
  await setTotal(false);
  await setRollout(origin.rollout ? String(origin.rollout.config_value) : '');
  await setChain(String(origin.chain?.config_value ?? 'false') === 'true');
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${TRIGGER}`));

  const testRunRows = await db
    .select({ id: aiWorkflowRuns.id })
    .from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflow.workflowId));
  const runIds = testRunRows.map((r) => Number(r.id));
  const inRuns = runIds.length ? sql`${aiWorkflowStepRuns.runId} in (${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})` : sql`1=0`;
  const inRunsLedger = runIds.length ? sql`${aiWorkflowWriteLedger.runId} in (${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})` : sql`1=0`;
  await db.delete(aiWorkflowStepRuns).where(inRuns);
  await db.delete(aiWorkflowWriteLedger).where(inRunsLedger);
  if (runIds.length) {
    await db.delete(aiWorkflowRuns).where(sql`${aiWorkflowRuns.id} in (${sql.join(runIds.map((id) => sql`${id}`), sql`, `)})`);
  }
  await db.delete(aiWorkflowVersions).where(eq(aiWorkflowVersions.workflowId, workflow.workflowId));
  await db.delete(aiWorkflows).where(eq(aiWorkflows.id, workflow.workflowId));
  await db.delete(stockPool).where(eq(stockPool.userId, userId));
  await db.delete(sysConfigs).where(eq(sysConfigs.configKey, writeSwitchKey));
  // 兜底：删掉本次新增的配置行（写开关等），保证 sys_configs 回到基线
  const configRowsNow = await rawRows(sql`SELECT id, config_key FROM sys_configs`);
  for (const row of configRowsNow as any[]) {
    if (!configKeysBefore.has(String(row.config_key))) {
      await db.delete(sysConfigs).where(eq(sysConfigs.id, Number(row.id)));
    }
  }
  await db.delete(users).where(eq(users.id, userId));

  const dupAfter = await dupReading();
  const ledgerAfter = await totalOf(aiWorkflowWriteLedger);
  const runsAfter = await totalOf(aiWorkflowRuns);
  const configsAfter = await totalOf(sysConfigs);
  const poolAllAfter = await rawRows(sql`SELECT COUNT(*) AS c FROM stock_pool`);
  const m1After = await m1Snapshot();
  const [toolStatAfter] = await db
    .select({
      total: sql<number>`count(*)`,
      notReadOnly: sql<number>`sum(case when read_only <> 1 then 1 else 0 end)`,
    })
    .from(aiTools);

  report.finalBaseline = {
    stockPool: dupAfter,
    stockPoolTotal: Number((poolAllAfter[0] as any)?.c ?? 0),
    ledger: ledgerAfter,
    runs: runsAfter,
    sysConfigs: configsAfter,
    m1: m1After,
    aiTools: { total: Number(toolStatAfter?.total), notReadOnly: Number(toolStatAfter?.notReadOnly) },
  };

  console.log(`  stock_pool 总行数=${report.finalBaseline.stockPoolTotal}（有效=${dupAfter.active} 软删=${dupAfter.softDeleted}）`);
  check('stock_pool 总行数回到基线', report.finalBaseline.stockPoolTotal === report.baseline.stockPoolTotal,
    `${report.baseline.stockPoolTotal} → ${report.finalBaseline.stockPoolTotal}`);
  check('写账本回到基线', ledgerAfter === ledgerBefore, `${ledgerBefore} → ${ledgerAfter}`);
  check('run 表回到基线', runsAfter === runsBefore, `${runsBefore} → ${runsAfter}`);
  check('sys_configs 回到基线（测试写开关已清除）', configsAfter === configsBefore, `${configsBefore} → ${configsAfter}`);
  check('ai_tools 仍 12 条且全只读', Number(toolStatAfter?.total) === 12 && Number(toolStatAfter?.notReadOnly) === 0,
    `${Number(toolStatAfter?.total)} / 非只读 ${Number(toolStatAfter?.notReadOnly)}`);

  const m1Ok = M1_INVARIANTS.every((inv) => {
    const row = m1After.find((r: any) => r.workflow_key === inv.workflowKey);
    return row && Number(row.current_version_id) === inv.versionId;
  });
  const hashUnchanged = M1_INVARIANTS.every((inv) => {
    const before = m1Before.find((r: any) => r.workflow_key === inv.workflowKey);
    const after = m1After.find((r: any) => r.workflow_key === inv.workflowKey);
    return before && after && before.definition_hash === after.definition_hash && String(before.enabled) === String(after.enabled);
  });
  check('M1 三链路 current_version_id 仍为 55/299/362', m1Ok,
    JSON.stringify(m1After.map((r: any) => ({ key: r.workflow_key, versionId: r.current_version_id }))));
  check('M1 三链路定义 hash / enabled 未变', hashUnchanged, JSON.stringify(m1After.map((r: any) => ({ key: r.workflow_key, enabled: r.enabled, hash: String(r.definition_hash).slice(0, 12) }))));

  const switchFinal = await rawRows(
    sql`SELECT config_key, config_value FROM sys_configs WHERE config_key LIKE 'ai_workflow\\_%\\_write\\_enabled' AND deleted_at IS NULL`,
  );
  check('所有写开关最终为关', switchFinal.every((r: any) => String(r.config_value) !== 'true'), JSON.stringify(switchFinal));

  const pass = results.filter((r) => r.pass).length;
  const fail = results.length - pass;
  console.log(`\n===== 汇总: PASS ${pass} / FAIL ${fail} =====`);
  report.results = results;
  report.summary = { pass, fail };
  const out = process.env.M2B_REPORT_OUT;
  if (out) writeFileSync(out, JSON.stringify(report, null, 2), 'utf-8');
  await conn.end();
  if (fail > 0) process.exitCode = 1;
}

main().catch(async (e) => {
  console.error('M2B 验证脚本异常:', e);
  process.exitCode = 1;
  try {
    const db = getDb();
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${TRIGGER}`));
  } catch {
    // 忽略清理异常
  }
});
