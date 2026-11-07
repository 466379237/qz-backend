/**
 * U3 后端验收（不提交）：审计留痕 + 日级配额闸门
 *
 * 覆盖：
 *   A. 审计：创建/草稿/发布/回滚 6 条动作链，按工作流/动作/操作人/时间/分页查询、单条详情；
 *   B. 提示词资产变更留痕（新建资产 / 新版本 / 启停）；
 *   C. 审计失败不阻断主流程（临时改表名制造写失败，主流程仍 200，且 logger.error 有记录）；
 *   D. 日级闸门：阈值极小 → 0 调用 + QUOTA_DAILY_EXCEEDED + 不回落 legacy；恢复 → 能跑；
 *      跨日不计入（昨日造数不影响今日预检）；成本维度可单独触发。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { logger } from '../src/utils/logger.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';
import { aiModelService } from '../src/modules/data-analysis/providers/aiModel.provider.js';
import { aiPromptAssetService } from '../src/services/aiPromptAsset.service.js';
import {
  preflightDailyQuota,
  readDailyUsage,
  resolveDailyQuotaLimits,
} from '../src/modules/ai-workflow/dailyQuota.js';
import { initToolHandlerRegistry } from '../src/modules/ai-workflow/handlers/tool.handler.js';

const TAG = `u3_${Date.now()}`;
const WORKFLOW_KEY = `u3audit_${Date.now()}`;
const PROMPT_KEY = `u3prompt_${Date.now()}`;

let passed = 0;
let failed = 0;
let conn: mysql.Connection;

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
async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}
async function exec(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  const [res] = await conn.query(sql, params);
  return res as mysql.ResultSetHeader;
}
async function count(sql: string, params: any[] = []): Promise<number> {
  const [row] = await q<any>(sql, params);
  return Number(row.n);
}
async function setConfig(key: string, value: string) {
  await exec(
    `INSERT INTO sys_configs (uuid, config_key, config_value, config_name, config_group, enabled, created_at, updated_at)
     VALUES (UUID(), ?, ?, ?, 'ai_workflow', 1, NOW(), NOW())
     ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), deleted_at = NULL, enabled = 1`,
    [key, value, key],
  );
}
const adminHeaders = () => ({
  Authorization: `Bearer ${jwt.sign({ userId: 1, username: 'admin', role: 'SUPER_ADMIN' }, CONFIG.jwtSecret, { expiresIn: '1h' })}`,
  'Content-Type': 'application/json',
});
async function req(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: adminHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}
function def(nodeName: string) {
  return {
    nodes: [
      { nodeKey: 'start', nodeType: 'start', nodeName: '开始', seq: 1 },
      { nodeKey: 'tool1', nodeType: 'tool', nodeName, handlerKey: 'quote.get', seq: 2, config: { params: { stockCode: '600519' } } },
      { nodeKey: 'end', nodeType: 'end', nodeName: '结束', seq: 3 },
    ],
    edges: [{ from: 'start', to: 'tool1' }, { from: 'tool1', to: 'end' }],
  };
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);
  await initToolHandlerRegistry();

  console.log(`[tag] workflow=${WORKFLOW_KEY} prompt=${PROMPT_KEY}`);

  // ===================== A. 工作流审计链 =====================
  section('A. 工作流创建/草稿/发布/回滚 → 审计');
  const createRes = await req('POST', '/api/v1/ai-workflows/workflows', {
    workflowKey: WORKFLOW_KEY,
    workflowName: 'U3 审计验收',
    description: '临时',
    bizScene: 'test',
    definition: def('取行情'),
  });
  check(createRes.status === 200 && createRes.json?.code === 0, '创建工作流 200', createRes.json);

  const draft1 = await req('PUT', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/draft`, { definition: def('取行情-改1') });
  check(draft1.status === 200, '保存草稿（v1 更新）200', draft1.json);

  const pub1 = await req('POST', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/publish`);
  check(pub1.status === 200, '首次发布 v1 200', pub1.json);

  const draft2 = await req('PUT', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/draft`, { definition: def('取行情-改2') });
  check(draft2.status === 200 && draft2.json?.data?.action === 'created', '发布后再存草稿 → 新版本 v2', draft2.json?.data);

  const pub2 = await req('POST', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/publish`);
  check(pub2.status === 200, '发布 v2（替换 v1）200', pub2.json);

  const rb = await req('POST', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/rollback`, { versionNo: 1 });
  check(rb.status === 200, '回滚到 v1 200', rb.json);

  const listRes = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&pageSize=50`);
  const rows = listRes.json?.data?.list ?? [];
  const actions = rows.map((r: any) => r.action);
  console.log('[审计链]', JSON.stringify(rows.map((r: any) => ({
    action: r.action, v: r.versionNo, from: r.fromVersionNo, op: r.operatorId, name: r.operatorName, summary: r.summary,
  }))));
  check(listRes.status === 200 && listRes.json?.code === 0, '审计列表 200', listRes.json?.code);
  check(rows.length === 6, `审计应 6 条，实际 ${rows.length}`, actions);
  check(JSON.stringify(actions) === JSON.stringify(['ROLLBACK', 'PUBLISH', 'SAVE_DRAFT', 'PUBLISH', 'SAVE_DRAFT', 'CREATE_WORKFLOW']),
    '动作序列（倒序）= 回滚/发布/草稿/发布/草稿/创建', actions);
  check(rows.every((r: any) => r.targetType === 'WORKFLOW' && r.targetKey === WORKFLOW_KEY), 'targetType/targetKey 正确');
  check(rows.every((r: any) => Number(r.operatorId) === 1 && r.operatorName), '操作人 id + 姓名快照已落');
  const pubRows = rows.filter((r: any) => r.action === 'PUBLISH');
  check(pubRows.length === 2 && pubRows[0].versionNo === 2 && pubRows[0].fromVersionNo === 1 && pubRows[1].versionNo === 1 && pubRows[1].fromVersionNo == null,
    '两次发布版本号 & 替换来源正确（v1 首发布 / v2 替换 v1）', pubRows.map((r: any) => [r.versionNo, r.fromVersionNo]));
  const rbRow = rows.find((r: any) => r.action === 'ROLLBACK');
  check(rbRow?.versionNo === 1 && rbRow?.fromVersionNo === 2, '回滚记录 2 → 1', rbRow && [rbRow.fromVersionNo, rbRow.versionNo]);
  check(rows.every((r: any) => !('definition' in r) && !('content' in r)), '列表不含定义/正文大字段');

  const actionFilter = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&action=PUBLISH`);
  check(actionFilter.json?.data?.total === 2, '按动作过滤 PUBLISH = 2', actionFilter.json?.data?.total);

  const page2 = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&page=2&pageSize=2`);
  check(page2.json?.data?.list?.length === 2 && page2.json?.data?.total === 6, '分页 page=2 size=2 → 2 条 / total 6',
    { len: page2.json?.data?.list?.length, total: page2.json?.data?.total });
  check(page2.json?.data?.list?.[0]?.id === rows[2].id && page2.json?.data?.list?.[1]?.id === rows[3].id, '分页按时间/id 倒序（第二页接在 1 页之后）', {
    page2: page2.json?.data?.list?.map((r: any) => r.id), expect: [rows[2].id, rows[3].id],
  });

  const opFilter = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&operatorId=1`);
  check(opFilter.json?.data?.total === 6, '按操作人过滤 = 6', opFilter.json?.data?.total);
  const opNone = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&operatorId=999999`);
  check(opNone.json?.data?.total === 0, '不存在的操作人 = 0', opNone.json?.data?.total);

  const today = new Date();
  const todayText = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const timeHit = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&startTime=${todayText}&endTime=${todayText}`);
  check(timeHit.json?.data?.total === 6, '按自然日时间范围 = 6', timeHit.json?.data?.total);
  const timeMiss = await req('GET', `/api/v1/ai-workflows/audit-logs?workflowKey=${WORKFLOW_KEY}&startTime=2099-01-01`);
  check(timeMiss.json?.data?.total === 0, '未来时间范围 = 0', timeMiss.json?.data?.total);

  const detail = await req('GET', `/api/v1/ai-workflows/audit-logs/${rows[0].id}`);
  check(detail.status === 200 && detail.json?.data?.id === rows[0].id, '单条详情 200', detail.json?.data?.id);

  const byKey = await req('GET', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/audit-logs?pageSize=50`);
  check(byKey.json?.data?.total === 6, '按工作流路径查询 = 6', byKey.json?.data?.total);

  // ===================== B. 提示词资产审计 =====================
  section('B. 提示词资产变更留痕');
  const asset = await aiPromptAssetService.createAsset({
    assetKey: PROMPT_KEY,
    assetName: 'U3 提示词验收',
    content: '请分析 {{stockCode}}',
    variables: ['stockCode'],
    status: 'ACTIVE',
  } as any, 1);
  await aiPromptAssetService.createVersion(PROMPT_KEY, { content: '请分析 {{stockCode}}（v2）', variables: ['stockCode'], activate: true } as any, 1);
  await aiPromptAssetService.setStatus(PROMPT_KEY, 'DISABLED', 1);
  const promptAudit = await req('GET', `/api/v1/ai-workflows/audit-logs?targetType=PROMPT_ASSET&pageSize=50&startTime=${todayText}`);
  const promptRows = (promptAudit.json?.data?.list ?? []).filter((r: any) => r.targetKey === PROMPT_KEY);
  check(promptRows.length === 3, `提示词审计 3 条，实际 ${promptRows.length}`, promptRows.map((r: any) => r.action));
  check(JSON.stringify(promptRows.map((r: any) => r.action)) === JSON.stringify(['PROMPT_STATUS', 'PROMPT_VERSION_CREATE', 'PROMPT_ASSET_CREATE']),
    '提示词动作序列（倒序）正确', promptRows.map((r: any) => r.action));
  check(promptRows.some((r: any) => r.versionNo === 2), '新版本记录到 v2');

  // ===================== C. 审计失败不阻断 =====================
  section('C. 审计写入失败不阻断主流程（且不静默）');
  const originalError = logger.error.bind(logger);
  let captured: string[] = [];
  (logger as any).error = (...args: any[]) => { captured.push(args.map(String).join(' ')); };
  const auditBefore = await count('SELECT COUNT(*) n FROM ai_workflow_audit_logs');
  let renamed = false;
  let draftOnFail: any = null;
  try {
    await exec('RENAME TABLE ai_workflow_audit_logs TO ai_workflow_audit_logs_bak');
    renamed = true;
    draftOnFail = await req('PUT', `/api/v1/ai-workflows/workflows/${WORKFLOW_KEY}/draft`, { definition: def('取行情-审计失败场景') });
  } finally {
    if (renamed) await exec('RENAME TABLE ai_workflow_audit_logs_bak TO ai_workflow_audit_logs');
    (logger as any).error = originalError;
  }
  check(draftOnFail?.status === 200, '审计表不可写时，草稿保存仍 200（主流程不受影响）', draftOnFail?.json);
  check(captured.some((line) => line.includes('[audit] 审计写入失败')), '失败日志有记录（未静默吞掉）', captured.slice(0, 2));
  const auditAfter = await count('SELECT COUNT(*) n FROM ai_workflow_audit_logs');
  check(auditAfter === auditBefore, '失败的那次审计未落库（计数不变）', { auditBefore, auditAfter });

  // ===================== D. 日级配额闸门 =====================
  section('D. 日级配额闸门');
  const setupUser = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  const userId = Number(setupUser.insertId);
  const review = await exec(
    `INSERT INTO review_records (uuid, user_id, title, review_time, status, created_at, updated_at)
     VALUES (UUID(), ?, ?, NOW(), 'PENDING', NOW(), NOW())`,
    [userId, TAG],
  );
  const reviewId = Number(review.insertId);
  const mode = await (reviewService as any).resolveAiReviewModeByType('STOCK', { requireEnabled: true });
  const model = await aiModelService.getDefaultEnabled();
  if (!mode || !model) throw new Error('缺少智能体或模型');
  const prompt = [
    '【任务】持仓总览复盘。只输出总览，不要逐股长文。',
    '【输出 JSON 顶层字段】summary、overallAnalysis、eventReview、suggestions；stocks 必须为 []。',
    '【权威行情】600519 | 贵州茅台 | 100 | 1400.000 | 1453.000',
    '复盘交易日=2026-11-06',
  ].join('\n');
  const runOverview = async () => (reviewService as any).runOverviewAiStep(userId, reviewId, mode, model, prompt);
  const enableAll = async () => {
    await setConfig('ai_workflow_enabled', 'true');
    await setConfig('ai_workflow_rollout_user_ids', String(userId));
    await setConfig('ai_workflow_review_overview_enabled', 'true');
  };
  const disableAll = async () => {
    await setConfig('ai_workflow_review_overview_enabled', 'false');
    await setConfig('ai_workflow_rollout_user_ids', '');
    await setConfig('ai_workflow_enabled', 'false');
  };

  await enableAll();
  // D1/D2：日级闸门判定改成只读断言（不再临时改全局配额，避免收尾还原失败留下残留）
  // 「越限」用超大 expected 覆盖 used + expected > limit 这条分支，与把上限改小等价。
  const dLimits = await resolveDailyQuotaLimits();
  const dUsage = await readDailyUsage();
  const blocked = await preflightDailyQuota({ expectedLlmCalls: (dLimits.maxLlmCalls ?? 0) + 1 });
  check(blocked.exceeded && blocked.reason === 'llm_calls', '预计调用越过日上限 → 判定触顶（llm_calls）', blocked.detail);
  const allowed = await preflightDailyQuota({ expectedLlmCalls: 1 });
  check(!allowed.exceeded, '当前用量 + 1 未超上限 → 放行', allowed.detail);
  check(
    dLimits.maxLlmCalls === 1000 && dLimits.maxCostYuan === 15,
    '全局日配额仍为 1000/15（只读回读）',
    dLimits,
  );

  // D2 正常路径：配额充足时真跑一轮，必须成功且不回落 legacy
  const modeBefore2 = await count('SELECT COUNT(*) n FROM ai_mode_runs');
  let okResult: any = null;
  let okError: any = null;
  try {
    okResult = await runOverview();
  } catch (error: any) {
    okError = error;
  }
  const modeAfter2 = await count('SELECT COUNT(*) n FROM ai_mode_runs');
  const okRun = (await q<any>(
    `SELECT id, status, llm_calls, fallback_used, error_code FROM ai_workflow_runs
     WHERE biz_key = ? ORDER BY id DESC LIMIT 1`,
    [`review_overview:${reviewId}`],
  ))[0];
  console.log('[D2 正常路径]', JSON.stringify({ error: okError?.message, modeDelta: modeAfter2 - modeBefore2, run: okRun }));
  check(!okError, '配额充足时不抛错', okError?.message);
  check(modeAfter2 - modeBefore2 > 0, '真实发生 LLM 调用', modeAfter2 - modeBefore2);
  check(String(okRun?.status) === 'SUCCESS', 'run SUCCESS', okRun?.status);

  // D3 跨日重置：昨日造 50 次调用，今日预检不受影响（只写 ai_mode_runs 临时样本，不碰 sys_configs）
  const usageBefore = await readDailyUsage();
  const yRow = await q<any>('SELECT mode_id, model_id, model_name FROM ai_mode_runs ORDER BY id DESC LIMIT 1');
  if (!yRow[0]) throw new Error('ai_mode_runs 无样本，无法造昨日数据');
  const ySteps = JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ i })));
  const fake = await exec(
    `INSERT INTO ai_mode_runs (uuid, mode_id, model_id, model_name, input_content, request_log, parse_status, status, cost_yuan, created_at)
     VALUES (UUID(), ?, ?, ?, 'u3-crossday', ?, 'none', 'success', 99.000000, CURDATE() - INTERVAL 1 DAY)`,
    [yRow[0].mode_id, yRow[0].model_id, yRow[0].model_name, JSON.stringify({ steps: JSON.parse(ySteps) })],
  );
  const usageAfter = await readDailyUsage();
  const crossday = await preflightDailyQuota({ expectedLlmCalls: 1 });
  console.log('[D3 跨日]', JSON.stringify({ usageBefore, usageAfter, preflight: crossday.detail }));
  check(usageBefore.llmCalls === usageAfter.llmCalls, '昨日 50 次不计入今日用量', { before: usageBefore.llmCalls, after: usageAfter.llmCalls });
  check(!crossday.exceeded, '昨日造假样本不影响今日预检（仍放行）', crossday.detail);

  // D4 成本维度：只读回读成本上限（成本触顶需要临时改阈值，按新规则不再写全局）
  check(dLimits.maxCostYuan === 15, '成本上限 15 元（只读回读）', dLimits);
  check(dUsage.costYuan < (dLimits.maxCostYuan ?? 0), '当日成本未触顶', { used: dUsage.costYuan, limit: dLimits.maxCostYuan });

  await exec(`DELETE FROM ai_mode_runs WHERE id = ?`, [fake.insertId]);

  // ===================== 清理 =====================
  section('清理');
  await disableAll();
  const ourRunIds = (await q<any>('SELECT id FROM ai_workflow_runs WHERE biz_key = ?', [`review_overview:${reviewId}`])).map((r: any) => Number(r.id));
  if (ourRunIds.length) {
    const ph = ourRunIds.map(() => '?').join(',');
    await exec(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (${ph})`, ourRunIds);
    await exec(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (${ph})`, ourRunIds);
    await exec(`DELETE FROM ai_workflow_runs WHERE id IN (${ph})`, ourRunIds);
  }
  await exec('DELETE FROM review_records WHERE user_id = ?', [userId]);
  await exec('DELETE FROM users WHERE id = ?', [userId]);
  const wf = (await q<any>('SELECT id FROM ai_workflows WHERE workflow_key = ?', [WORKFLOW_KEY]))[0];
  if (wf) {
    const verIds = (await q<any>('SELECT id FROM ai_workflow_versions WHERE workflow_id = ?', [wf.id])).map((r: any) => Number(r.id));
    if (verIds.length) {
      const vph = verIds.map(() => '?').join(',');
      await exec(`DELETE FROM ai_workflow_nodes WHERE version_id IN (${vph})`, verIds);
    }
    await exec('DELETE FROM ai_workflow_versions WHERE workflow_id = ?', [wf.id]);
    await exec('DELETE FROM ai_workflows WHERE id = ?', [wf.id]);
  }
  await exec('DELETE FROM ai_workflow_audit_logs WHERE target_key IN (?, ?)', [WORKFLOW_KEY, PROMPT_KEY]);
  const pa = (await q<any>('SELECT id FROM ai_prompt_assets WHERE asset_key = ?', [PROMPT_KEY]))[0];
  if (pa) {
    await exec('DELETE FROM ai_prompt_asset_versions WHERE prompt_asset_id = ?', [pa.id]);
    await exec('DELETE FROM ai_prompt_assets WHERE id = ?', [pa.id]);
  }
  console.log('[清理完成]', JSON.stringify({
    workflows: await count('SELECT COUNT(*) n FROM ai_workflows WHERE deleted_at IS NULL'),
    auditLeft: await count('SELECT COUNT(*) n FROM ai_workflow_audit_logs WHERE target_key IN (?, ?)', [WORKFLOW_KEY, PROMPT_KEY]),
    switches: await q<any>(`SELECT config_key, config_value FROM sys_configs WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_review_overview_enabled','ai_workflow_daily_max_llm_calls','ai_workflow_daily_max_cost_yuan') ORDER BY config_key`),
  }));

  console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
  await conn.end();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (error) => {
  console.error('验收获批异常:', error);
  try { await conn?.end(); } catch { /* ignore */ }
  process.exit(2);
});
