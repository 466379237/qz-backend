import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { and, eq } from 'drizzle-orm';
import app from '../src/app.js';
import { initDatabase, getDb } from '../src/config/database.js';
import { CONFIG } from '../src/config/index.js';
import { generateUuid } from '../src/utils/uuid.js';
import { aiTools, aiWorkflowRuns, aiWorkflowStepRuns } from '../src/db/schema.js';
import { findRouteFields } from '../src/services/aiTool.service.js';
import { stockPoolService } from '../src/services/stockPool.service.js';
import { hotspotService } from '../src/services/hotspot.service.js';
import { holderProvider } from '../src/modules/data-fetch/providers/holder.provider.js';
import { quoteProvider } from '../src/modules/data-fetch/providers/quote.provider.js';
import {
  executeTool,
  getToolRegistryStatus,
  initToolHandlerRegistry,
} from '../src/modules/ai-workflow/handlers/tool.handler.js';

/**
 * B2 只读工具冒烟测试
 * 覆盖：13 条可列出 / 开放 8 条 / 响应无 url|method / 白名单外拒绝且底层调用 0 /
 *       非法参数 1001 / 未鉴权 1003 / 写工具门禁 / 审计落 step_runs。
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

async function createTestRun(tag: string): Promise<number> {
  const db = getDb();
  const runNo = `WFTEST-${tag}-${Date.now()}-${Math.floor(Math.random() * 1000)}`.slice(0, 40);
  await db.insert(aiWorkflowRuns).values({
    uuid: generateUuid(),
    workflowId: 1,
    versionId: 1,
    runNo,
    triggerType: 'API',
    triggerUserId: 1,
    status: 'RUNNING',
    startedAt: new Date(),
  } as any);
  const rows = await db
    .select({ id: aiWorkflowRuns.id })
    .from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.runNo, runNo))
    .limit(1);
  return Number(rows[0]?.id);
}

async function cleanupRun(runId: number) {
  const db = getDb();
  await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, runId));
  await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, runId));
}

async function main() {
  await initDatabase();
  const gate = await initToolHandlerRegistry();
  check(gate.ok, `启动自检通过（登记 ${gate.total} 条，异常 ${gate.offending.length} 条）`, gate.offending);
  const status = getToolRegistryStatus();
  // 工具数量随迁移增长，断言改为「包含关系 + 与库一致」，避免每次新增工具就误报
  const requiredDataTools = ['data.quote.fetch', 'data.kline.fetch', 'data.sector.fetch'];
  check(
    status.handlerKeys.length >= 13 && requiredDataTools.every((key) => status.handlerKeys.includes(key)),
    `本地 handler 注册 ${status.handlerKeys.length} 条（含 3 个 data.*）`,
    status.handlerKeys,
  );

  const token = jwt.sign(
    { userId: 1, username: 'smoke', role: 'SUPER_ADMIN' },
    CONFIG.jwtSecret,
    { expiresIn: '1h' },
  );
  const authHeaders = { Authorization: `Bearer ${token}` };

  // ---------- 1. 注册表列表 / 详情 / 无 url|method ----------
  section('1. 注册表接口（列表瘦投影 + 详情 schema + 无 url/method）');
  const listRes = await app.request('/api/v1/ai/tools?page=1&pageSize=50', { headers: authHeaders });
  const listJson: any = await listRes.json();
  check(listRes.status === 200 && listJson.code === 0, 'GET /api/v1/ai/tools 返回 200 + code=0', listJson);
  // 期望值以库为准（迁移会持续登记新工具），避免硬编码数量造成假失败
  const dbTools = await getDb()
    .select({ toolKey: aiTools.toolKey, aiEnabled: aiTools.aiEnabled })
    .from(aiTools);
  const expectedTotal = dbTools.length;
  const expectedEnabled = dbTools.filter((item) => Boolean(Number(item.aiEnabled))).length;
  check(listJson?.data?.total === expectedTotal, `工具总数与库一致（total=${listJson?.data?.total}, db=${expectedTotal}）`);
  check(Array.isArray(listJson?.data?.list) && listJson.data.list.length === expectedTotal, `列表返回 ${expectedTotal} 条（实际 ${listJson?.data?.list?.length}）`);
  const enabledCount = (listJson?.data?.list ?? []).filter((item: any) => item.aiEnabled === true).length;
  check(enabledCount === expectedEnabled, `开放数与库一致（${enabledCount}/${expectedEnabled}）`);
  const firstItemKeys = Object.keys(listJson?.data?.list?.[0] ?? {});
  check(!firstItemKeys.includes('inputSchema') && !firstItemKeys.includes('capabilityBrief'), '列表为瘦投影，不含 inputSchema/capabilityBrief', firstItemKeys);
  const listRouteHits = findRouteFields(listJson);
  check(listRouteHits.length === 0, `列表响应递归断言无 url/method（命中 ${listRouteHits.length}）`, listRouteHits);

  const detailRes = await app.request('/api/v1/ai/tools/quote.get', { headers: authHeaders });
  const detailJson: any = await detailRes.json();
  check(detailRes.status === 200 && detailJson.code === 0, 'GET /api/v1/ai/tools/quote.get 返回 200', detailJson);
  check(detailJson?.data?.toolKey === 'quote.get' && !!detailJson?.data?.inputSchema, '详情含 toolKey 与 inputSchema');
  check(detailJson?.data?.riskLevel === 'READ' && detailJson?.data?.readOnly === true, '详情 riskLevel=READ / readOnly=true');
  const detailRouteHits = findRouteFields(detailJson);
  check(detailRouteHits.length === 0, `详情响应递归断言无 url/method（命中 ${detailRouteHits.length}）`, detailRouteHits);

  const missingRes = await app.request('/api/v1/ai/tools/not-exists', { headers: authHeaders });
  const missingJson: any = await missingRes.json();
  check(missingJson.code === 1005, `不存在工具返回 1005（实际 ${missingJson.code}）`);

  const unauthRes = await app.request('/api/v1/ai/tools');
  const unauthJson: any = await unauthRes.json();
  check(unauthRes.status === 401 && unauthJson.code === 1003, `未鉴权返回 401 + 1003（实际 ${unauthRes.status}/${unauthJson.code}）`);

  // ---------- 2. 白名单拒绝（底层调用次数 0） ----------
  section('2. 白名单闸口：未开放工具拒绝且底层 service 调用 0');
  const denyRunId = await createTestRun('deny');
  let hotspotCalls = 0;
  const originalHotspot = hotspotService.getLatestWeeklyAnalysisRun;
  (hotspotService as any).getLatestWeeklyAnalysisRun = async (...args: any[]) => {
    hotspotCalls++;
    return (originalHotspot as any).apply(hotspotService, args);
  };
  try {
    let deniedError: any = null;
    try {
      await executeTool({ toolKey: 'hotspot.latestWeekly', params: {}, userId: 1, runId: denyRunId });
    } catch (error: any) {
      deniedError = error;
    }
    check(!!deniedError && deniedError.code === 2001 && deniedError.errorCode === 'TOOL_NOT_ALLOWED', '未开放工具调用被 2001 TOOL_NOT_ALLOWED 拒绝', deniedError?.message);
    check(hotspotCalls === 0, `hotspotService.getLatestWeeklyAnalysisRun 调用次数=0（实际 ${hotspotCalls}）`);
  } finally {
    hotspotService.getLatestWeeklyAnalysisRun = originalHotspot;
  }

  const denySteps = await getDb()
    .select({ status: aiWorkflowStepRuns.status, nodeType: aiWorkflowStepRuns.nodeType, handlerKey: aiWorkflowStepRuns.handlerKey, errorMessage: aiWorkflowStepRuns.errorMessage })
    .from(aiWorkflowStepRuns)
    .where(eq(aiWorkflowStepRuns.runId, denyRunId));
  check(denySteps.length === 1 && denySteps[0].status === 'FAILED', `拒绝调用仍落审计 1 条 FAILED（实际 ${denySteps.length}）`, denySteps);
  check(denySteps[0]?.nodeType === 'tool' && denySteps[0]?.handlerKey === 'hotspot.latestWeekly', '审计 node_type=tool + handler_key=tool_key');
  check(String(denySteps[0]?.errorMessage ?? '').includes('2001'), '审计记录错误码 2001', denySteps[0]?.errorMessage);
  await cleanupRun(denyRunId);

  // 未登记 key 也拒绝
  const unknownRunId = await createTestRun('unknown');
  let quoteCalls = 0;
  const originalQuote = quoteProvider.get;
  (quoteProvider as any).get = async (...args: any[]) => {
    quoteCalls++;
    return (originalQuote as any).apply(quoteProvider, args);
  };
  try {
    let unknownError: any = null;
    try {
      await executeTool({ toolKey: 'quote.raw', params: { code: '600000' }, userId: 1, runId: unknownRunId });
    } catch (error: any) {
      unknownError = error;
    }
    check(!!unknownError && unknownError.code === 2001, '未登记 key 返回 2001', unknownError?.message);
    check(quoteCalls === 0, `quoteProvider.get 调用次数=0（实际 ${quoteCalls}）`);
  } finally {
    quoteProvider.get = originalQuote;
  }
  await cleanupRun(unknownRunId);

  // ---------- 3. 非法参数 1001 ----------
  section('3. 非法入参：参数校验先于 service 调用');
  const invalidRunId = await createTestRun('invalid');
  let holderCalls = 0;
  const originalHolder = holderProvider.getHolderTrend;
  (holderProvider as any).getHolderTrend = async (...args: any[]) => {
    holderCalls++;
    return (originalHolder as any).apply(holderProvider, args);
  };
  try {
    let invalidError: any = null;
    try {
      await executeTool({ toolKey: 'holder.trend', params: {}, userId: 1, runId: invalidRunId });
    } catch (error: any) {
      invalidError = error;
    }
    check(!!invalidError && invalidError.code === 1001 && invalidError.errorCode === 'INVALID_PARAMS', '缺少必填 stockCode 返回 1001', invalidError?.message);
    check(holderCalls === 0, `holderProvider.getHolderTrend 调用次数=0（实际 ${holderCalls}）`);
  } finally {
    holderProvider.getHolderTrend = originalHolder;
  }
  await cleanupRun(invalidRunId);

  // ---------- 4. 成功调用 + 审计落库 + 入参截断 ----------
  section('4. 成功调用与审计落库（step_runs / 入参截断）');
  const successRunId = await createTestRun('success');
  let stockPoolCalls = 0;
  const originalStockPoolGetList = stockPoolService.getList;
  (stockPoolService as any).getList = async () => {
    stockPoolCalls++;
    return { list: [], total: 0, page: 1, pageSize: 5 };
  };
  const longKeyword = 'A'.repeat(6000);
  let successResult: any = null;
  try {
    successResult = await executeTool({
      toolKey: 'stockpool.list',
      params: { keyword: longKeyword, page: 1, pageSize: 5 },
      userId: 1,
      runId: successRunId,
      nodeKey: 'tool:stockpool.list',
      seq: 1,
    });
    check(stockPoolCalls === 1, `白名单内工具调用 service 1 次（实际 ${stockPoolCalls}）`);
    check(successResult?.total === 0 && Array.isArray(successResult?.list), '返回体结构正确');
  } finally {
    stockPoolService.getList = originalStockPoolGetList;
  }

  const successSteps = await getDb()
    .select()
    .from(aiWorkflowStepRuns)
    .where(and(eq(aiWorkflowStepRuns.runId, successRunId), eq(aiWorkflowStepRuns.handlerKey, 'stockpool.list')));
  check(successSteps.length === 1 && successSteps[0].status === 'SUCCESS', `审计落 step_runs 成功 1 条（实际 ${successSteps.length}）`, successSteps);
  check(successSteps[0]?.nodeType === 'tool', '审计 node_type=tool');
  check(String(successSteps[0]?.inputJson ?? '').length <= 5000 && String(successSteps[0]?.inputJson ?? '').includes('[TRUNCATED]'), `input_json 截断到 ≤5000 字符（实际 ${String(successSteps[0]?.inputJson ?? '').length}）`);
  check(String(successSteps[0]?.inputSummary ?? '').length <= 500, `input_summary ≤500 字符（实际 ${String(successSteps[0]?.inputSummary ?? '').length}）`);
  check(Number(successSteps[0]?.durationMs) >= 0, `审计记录耗时（${successSteps[0]?.durationMs}ms）`);
  await cleanupRun(successRunId);

  // ---------- 5. 写工具硬门禁 ----------
  section('5. 写工具硬门禁：误插 WRITE 行后拒绝注册且调用 0');
  const rogueKey = 'test.write.gate';
  const db = getDb();
  try {
    await db.delete(aiTools).where(eq(aiTools.toolKey, rogueKey));
    await db.insert(aiTools).values({
      uuid: generateUuid(),
      toolKey: rogueKey,
      toolName: '测试写工具',
      toolGroup: 'QUOTE',
      riskLevel: 'WRITE',
      status: 'ACTIVE',
      aiEnabled: true,
      readOnly: false,
      auditVisible: false,
      ownerModule: 'test',
      capabilityBrief: null,
      inputSchema: null,
      outputSummary: null,
    } as any);

    const blockedGate = await initToolHandlerRegistry();
    check(blockedGate.ok === false && blockedGate.offending.some((row) => row.toolKey === rogueKey), `误插 WRITE 行后门禁失败（异常 ${blockedGate.offending.length} 条）`, blockedGate.offending);
    check(getToolRegistryStatus().ready === false, '门禁失败后注册状态 ready=false');

    let gateError: any = null;
    const beforeCalls = stockPoolCalls;
    const originalGateSpy = stockPoolService.getList;
    (stockPoolService as any).getList = async (...args: any[]) => {
      stockPoolCalls++;
      return (originalGateSpy as any).apply(stockPoolService, args);
    };
    try {
      try {
        await executeTool({ toolKey: 'stockpool.list', params: {}, userId: 1, runId: 999999 });
      } catch (error: any) {
        gateError = error;
      }
      check(!!gateError && gateError.code === 2001 && gateError.errorCode === 'TOOL_REGISTRY_NOT_READY', '门禁失败时执行返回 2001 TOOL_REGISTRY_NOT_READY', gateError?.message);
      check(stockPoolCalls === beforeCalls, `门禁失败时底层 service 调用次数不变（${beforeCalls} → ${stockPoolCalls}）`);
    } finally {
      stockPoolService.getList = originalGateSpy;
    }
    // 门禁失败时的审计行（runId=999999 不存在，允许落 trace，无外键约束）
    await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, 999999));
  } finally {
    await db.delete(aiTools).where(eq(aiTools.toolKey, rogueKey));
  }
  const restoredGate = await initToolHandlerRegistry();
  check(restoredGate.ok === true && getToolRegistryStatus().ready === true, '删除异常行后门禁恢复通过');

  section('结果');
  console.log(`PASS ${passed} / FAIL ${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('冒烟测试异常终止:', error);
    process.exitCode = 1;
  })
  .finally(() => {
    // 让连接池自然回收，避免 tsx 进程悬挂
    setTimeout(() => process.exit(process.exitCode ?? 0), 100);
  });
