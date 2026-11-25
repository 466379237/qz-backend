/**
 * 一次性验证脚本：QUOTA_DAILY_EXCEEDED 修复 + 缓存兜底 + 告警链路
 *
 * 覆盖：
 *   A. 配额闸门条件成立时（quota=1 + 当日 2 条 run），market_kline_v1 不再被 QUOTA_DAILY_EXCEEDED 拦截；
 *   B. 告警服务落库 + aiMonitor.listAlerts 可读；
 *   C. 三个日K源全部停用时，orchestrator 回退本地缓存并标注 staleReason；
 *   D. 无缓存时训练接口返回人话文案（不透出技术错误）；
 *   E. 有缓存时训练接口返回 stale=true + dataSource=db-cache。
 *
 * 运行：npx tsx .dev-run/verify-quota-fallback.ts
 * 所有临时数据 / 配置在 finally 中还原或删除。
 */
import 'dotenv/config';
import jwt from 'jsonwebtoken';
import { and, eq, inArray, isNull, like } from 'drizzle-orm';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase, getDb } from '../src/config/database.js';
import {
  aiModeRuns,
  aiWorkflowRunVars,
  aiWorkflowRuns,
  aiWorkflowStepRuns,
  dataSources,
  stockDailyBars,
  sysAlertLogs,
  sysConfigs,
  users,
} from '../src/db/schema.js';
import { generateUuid } from '../src/utils/uuid.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';
import { preflightDailyQuota } from '../src/modules/ai-workflow/dailyQuota.js';
import { dataFetch } from '../src/modules/data-fetch/index.js';
import { stockDailyBarService } from '../src/services/stockDailyBar.service.js';
import { systemAlertService } from '../src/services/systemAlert.service.js';
import { aiMonitorService } from '../src/services/aiMonitor.service.js';

const QUOTA_KEY = 'ai_workflow_daily_max_llm_calls';
const CACHE_KEY = 'market_kline_db_cache_enabled';
const TEMP_CODE = '999995';
const TEMP_RUN_PREFIX = 'qa-quota-';
const KLINE_SOURCES = ['tencent-ifzq', 'tencent-qq-proxy', 'sina-kline'];

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: any) {
  if (ok) {
    pass += 1;
    console.log(`  PASS ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`, detail === undefined ? '' : JSON.stringify(detail).slice(0, 500));
  }
}

/** 100 个工作日、截止 2020-01-10 的合成日K（旧数据 → 工作流缓存节点判 CACHE_STALE） */
function buildOldBars(count = 100) {
  const dates: string[] = [];
  const cursor = new Date(Date.UTC(2020, 0, 10));
  while (dates.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  dates.reverse();
  return dates.map((date, index) => {
    const close = Number((10 + index * 0.01).toFixed(2));
    return {
      date,
      open: Number((close - 0.02).toFixed(2)),
      close,
      high: Number((close + 0.2).toFixed(2)),
      low: Number((close - 0.2).toFixed(2)),
      volume: 100000,
      amount: 1000000,
    };
  });
}

async function readConfig(key: string): Promise<string | null> {
  const rows = await getDb()
    .select({ value: sysConfigs.configValue })
    .from(sysConfigs)
    .where(and(eq(sysConfigs.configKey, key), isNull(sysConfigs.deletedAt)))
    .limit(1);
  return rows[0]?.value ?? null;
}

async function writeConfig(key: string, value: string) {
  await getDb()
    .update(sysConfigs)
    .set({ configValue: value, updatedAt: new Date() })
    .where(and(eq(sysConfigs.configKey, key), isNull(sysConfigs.deletedAt)));
}

async function main() {
  await initDatabase();
  // 复刻 server 启动自检，否则 executeTool 会因 registryReady=false 直接拒绝
  await initToolHandlerRegistry();
  const db = getDb();

  const oldQuota = await readConfig(QUOTA_KEY);
  const oldCache = await readConfig(CACHE_KEY);
  const oldSourceStates = await db
    .select({ sourceKey: dataSources.sourceKey, enabled: dataSources.enabled })
    .from(dataSources)
    .where(inArray(dataSources.sourceKey, KLINE_SOURCES));

  let tempUserId = 0;
  let tempRunId = 0;

  try {
    // ---------- 准备：临时用户 + 当日 2 条 ai_mode_runs ----------
    const username = `qa_quota_${Date.now()}`;
    const insertedUser = await db
      .insert(users)
      .values({
        uuid: generateUuid(),
        username,
        passwordHash: 'qa-only-placeholder',
        displayName: 'QA配额验证',
        role: 'ADMIN',
      })
      .$returningId();
    tempUserId = insertedUser[0]?.id as number;

    for (let i = 0; i < 2; i += 1) {
      await db.insert(aiModeRuns).values({
        uuid: `${TEMP_RUN_PREFIX}${Date.now()}-${i}`,
        modeId: 0,
        modelId: 0,
        modelName: 'qa-temp',
        inputContent: 'qa-quota-verify',
        status: 'success',
      });
    }

    const token = jwt.sign(
      { userId: tempUserId, username, role: 'ADMIN' },
      CONFIG.jwtSecret,
      { expiresIn: '1h' },
    );

    console.log('===== A. 引擎日级配额豁免 =====');
    await writeConfig(QUOTA_KEY, '1');
    const daily = await preflightDailyQuota({ expectedLlmCalls: 0 });
    check('日级闸门条件确实成立（used >= limit）', daily.exceeded === true, daily);

    const outcome = await runWorkflow({
      workflowKey: 'market_kline_v1',
      userId: 0,
      triggerType: 'API',
      input: {
        paramsBySource: {
          'db-cache': { code: TEMP_CODE, limit: 100 },
          'tencent-ifzq': { code: TEMP_CODE, limit: 100 },
          'tencent-qq-proxy': { code: TEMP_CODE, limit: 100 },
          'sina-kline': { code: TEMP_CODE, limit: 100 },
        },
      },
      expectedLlmCalls: 0,
    });
    tempRunId = outcome.runId;
    check(
      'market_kline_v1 不再因 QUOTA_DAILY_EXCEEDED 被拦截',
      outcome.errorCodeName !== 'QUOTA_DAILY_EXCEEDED',
      { status: outcome.status, errorCodeName: outcome.errorCodeName },
    );

    console.log('===== B. 告警落库 + 监控查询 =====');
    await systemAlertService.raiseQuotaExceeded({
      workflowKey: 'market_kline_v1',
      runId: outcome.runId,
      detail: 'qa-quota-verify',
    });
    const alertRows = await db
      .select({ id: sysAlertLogs.id, alertType: sysAlertLogs.alertType })
      .from(sysAlertLogs)
      .where(eq(sysAlertLogs.alertType, 'WORKFLOW_QUOTA_EXCEEDED'))
      .limit(5);
    check('sys_alert_logs 已落库 WORKFLOW_QUOTA_EXCEEDED', alertRows.length > 0, alertRows);
    const monitorAlerts = await aiMonitorService.listAlerts({ alertType: 'WORKFLOW_QUOTA_EXCEEDED', limit: 5 });
    check('aiMonitor.listAlerts 可读到告警', monitorAlerts.length > 0, monitorAlerts.length);

    console.log('===== C. 源全失败 → 本地缓存兜底 =====');
    await stockDailyBarService.upsertBars(TEMP_CODE, buildOldBars(100), 'qa-temp');
    await writeConfig(CACHE_KEY, 'true');
    stockDailyBarService.resetConfigMemo();
    await db
      .update(dataSources)
      .set({ enabled: false, updatedAt: new Date() })
      .where(inArray(dataSources.sourceKey, KLINE_SOURCES));

    const cachedFetch = await dataFetch.kline.getDaily({ code: TEMP_CODE, limit: 100 });
    check('缓存兜底返回成功', cachedFetch.success === true, cachedFetch.message);
    check('兜底来源为 db-cache', cachedFetch.source === 'db-cache', cachedFetch.source);
    check('兜底结果带 staleReason', Boolean(cachedFetch.market?.staleReason), cachedFetch.market);
    check('兜底数据条数为 100', cachedFetch.data?.length === 100, cachedFetch.data?.length);

    console.log('===== D. 无缓存 + 源不可用 → 人话文案 =====');
    await writeConfig(CACHE_KEY, 'false');
    stockDailyBarService.resetConfigMemo();
    const noCacheRes = await app.request('/api/v1/training/market?code=999996', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const noCacheJson: any = await noCacheRes.json();
    check('训练接口返回非 0 业务码', noCacheJson.code !== 0, noCacheJson);
    check(
      '提示为清晰中文且不含技术错误',
      String(noCacheJson.message || '').includes('行情数据暂时不可用')
        && !/QUOTA_DAILY_EXCEEDED|market_kline_v1/.test(String(noCacheJson.message || '')),
      noCacheJson.message,
    );

    console.log('===== E. 有缓存 + 源不可用 → 训练接口 stale 标记 =====');
    await writeConfig(CACHE_KEY, 'true');
    stockDailyBarService.resetConfigMemo();
    const cachedRes = await app.request(`/api/v1/training/market?code=${TEMP_CODE}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const cachedJson: any = await cachedRes.json();
    check('训练接口返回 code=0', cachedJson.code === 0, cachedJson);
    check('data.stale=true', cachedJson.data?.stale === true, cachedJson.data);
    check('data.dataSource=db-cache', cachedJson.data?.dataSource === 'db-cache', cachedJson.data?.dataSource);
    check('data.lastBarDate 有值', Boolean(cachedJson.data?.lastBarDate), cachedJson.data?.lastBarDate);
    check('可选起始日非空', Array.isArray(cachedJson.data?.availableStartDates)
      && cachedJson.data.availableStartDates.length > 0, cachedJson.data?.availableStartDates?.length);
  } finally {
    // ---------- 还原配置 / 数据源 / 临时数据 ----------
    if (oldQuota !== null) await writeConfig(QUOTA_KEY, oldQuota);
    if (oldCache !== null) await writeConfig(CACHE_KEY, oldCache);
    stockDailyBarService.resetConfigMemo();

    for (const state of oldSourceStates) {
      await db
        .update(dataSources)
        .set({ enabled: state.enabled, updatedAt: new Date() })
        .where(eq(dataSources.sourceKey, state.sourceKey));
    }

    await db.delete(aiModeRuns).where(like(aiModeRuns.uuid, `${TEMP_RUN_PREFIX}%`));
    await db.delete(stockDailyBars).where(eq(stockDailyBars.stockCode, TEMP_CODE));
    if (tempRunId > 0) {
      await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, tempRunId));
      await db.delete(aiWorkflowRunVars).where(eq(aiWorkflowRunVars.runId, tempRunId));
      await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, tempRunId));
    }
    if (tempUserId > 0) await db.delete(users).where(eq(users.id, tempUserId));
  }

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(async (error) => {
  console.error(error);
  try {
    await getDb().$client.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
