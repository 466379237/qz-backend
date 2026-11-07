/**
 * 临时验收脚本：渠道商持仓检查的「真实单只 LLM 失败 → PARTIAL」与结构化失败语义
 *
 * A. 直接跑 channel_holding_v1（2 只，其中一只 item.modelId 指向不存在的模型）：
 *    验证 run=PARTIAL、llm_calls=成功项数、失败项下标与输入对齐、其余项照常产出。
 * B. 走 service 的 runChannelHoldingViaWorkflow（1 只坏代码 + 1 只正常）：
 *    验证前置取数失败被标为 DATA_FETCH，且不影响其余项；成功项 aiOutcome=SUCCESS。
 * 同时确认失败项 error.category / errorCode / message 能定位到具体股票。
 */
import 'dotenv/config';
import mysql from 'mysql2/promise';
import { CONFIG } from '../src/config/index.js';
import { initDatabase } from '../src/config/database.js';
import { reviewService } from '../src/modules/data-analysis/providers/business/review.provider.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';
import { runWorkflow } from '../src/modules/ai-workflow/engine.js';

const TAG = `wfchp_${Date.now()}`;
const BAD_MODEL_ID = 999999;

let conn: mysql.Connection;
let userId = 0;
let channelId = 0;
let modeRunBaseline = 0;

async function q<T = any>(sql: string, params: any[] = []): Promise<T[]> {
  const [rows] = await conn.query(sql, params);
  return rows as T[];
}
async function exec(sql: string, params: any[] = []): Promise<mysql.ResultSetHeader> {
  const [res] = await conn.query(sql, params);
  return res as mysql.ResultSetHeader;
}

async function setSwitch(key: string, value: string) {
  await q(`UPDATE sys_configs SET config_value = ?, updated_at = NOW() WHERE config_key = ?`, [value, key]);
}

const original = { total: '', users: '', link: '' };

async function cleanup() {
  await q(`DELETE FROM ai_workflow_step_runs WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [userId]);
  await q(`DELETE FROM ai_workflow_run_vars WHERE run_id IN (SELECT id FROM ai_workflow_runs WHERE trigger_user_id = ?)`, [userId]);
  await q(`DELETE FROM ai_workflow_runs WHERE trigger_user_id = ?`, [userId]);
  await q('DELETE FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]);
  await q('DELETE FROM review_records WHERE user_id = ?', [userId]);
  await q('DELETE FROM channel_stocks WHERE user_id = ?', [userId]);
  await q('DELETE FROM channels WHERE user_id = ?', [userId]);
  await q(`DELETE FROM stock_strategy_direction WHERE user_id = ? AND stock_code IN ('601398','600028')`, [userId]);
  await q(`DELETE FROM stock_ma_diff_history WHERE user_id = ? AND stock_code IN ('601398','600028')`, [userId]);
  await q('DELETE FROM users WHERE id = ?', [userId]);
}

async function main() {
  await initDatabase();
  conn = await mysql.createConnection(CONFIG.databaseUrl);
  modeRunBaseline = Number((await q<any>('SELECT COALESCE(MAX(id),0) AS n FROM ai_mode_runs'))[0].n);

  const sw = await q<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_channel_holding_enabled')`,
  );
  const cur: any = Object.fromEntries(sw.map((r: any) => [r.config_key, r.config_value]));
  original.total = cur.ai_workflow_enabled ?? '';
  original.users = cur.ai_workflow_rollout_user_ids ?? '';
  original.link = cur.ai_workflow_channel_holding_enabled ?? '';

  const u = await exec(
    `INSERT INTO users (uuid, username, password_hash, display_name, role, created_at, updated_at)
     VALUES (UUID(), ?, 'x', ?, 'ADMIN', NOW(), NOW())`,
    [TAG, TAG],
  );
  userId = Number(u.insertId);
  const ch = await exec(
    `INSERT INTO channels (uuid, user_id, name, enabled, created_at, updated_at) VALUES (UUID(), ?, ?, 1, NOW(), NOW())`,
    [userId, `${TAG}_channel`],
  );
  channelId = Number(ch.insertId);

  async function addStock(code: string, name: string): Promise<number> {
    const r = await exec(
      `INSERT INTO channel_stocks (uuid, channel_id, user_id, stock_code, stock_name, buy_range, stop_loss_range, position, created_at, updated_at)
       VALUES (UUID(), ?, ?, ?, ?, '8-9', '7.5', '1成', NOW(), NOW())`,
      [channelId, userId, code, name],
    );
    return Number(r.insertId);
  }

  const id398 = await addStock('601398', '工商银行');
  const id028 = await addStock('600028', '中国石化');

  await setSwitch('ai_workflow_enabled', 'true');
  await setSwitch('ai_workflow_rollout_user_ids', String(userId));
  await setSwitch('ai_workflow_channel_holding_enabled', 'true');

  const mode = await stockEvalService.resolveChannelHoldingAiMode({ requireEnabled: true });
  const model = await stockEvalService.resolveChannelHoldingAiModel();
  if (!mode || !model) throw new Error('模式/模型未配置，无法验证');

  // ---------- A. 真实单只 LLM 失败 → PARTIAL ----------
  const p1 = await stockEvalService.prepareChannelHoldingWorkflowItem('601398', '测试渠道', userId, mode);
  const p2 = await stockEvalService.prepareChannelHoldingWorkflowItem('600028', '测试渠道', userId, mode);

  const inputItems = [
    { channelId, channelName: '测试渠道', stockId: id398, stockCode: '601398', stockName: '工商银行', keyword: '601398', prompt: p1.prompt, modelId: model.id },
    // 关键：第二只指向不存在的模型 → 该只 llm 节点真实失败，第一只照常
    { channelId, channelName: '测试渠道', stockId: id028, stockCode: '600028', stockName: '中国石化', keyword: '600028', prompt: p2.prompt, modelId: BAD_MODEL_ID },
  ];

  const outcome = await runWorkflow({
    workflowKey: 'channel_holding_v1',
    userId,
    input: { modeId: mode.id, modelId: model.id, items: inputItems },
    bizKey: `channel_holding:partial:${TAG}`,
    triggerType: 'SCHEDULED',
    expectedLlmCalls: 2,
  });

  const out = outcome.output && typeof outcome.output === 'object' ? (outcome.output as any) : {};
  const outItems = Array.isArray(out.items) ? out.items : [];
  const [runRow] = await q<any>(
    `SELECT id, status, total_steps, llm_calls, cost_yuan, error_code, error_message, fallback_used
     FROM ai_workflow_runs WHERE id = ?`,
    [outcome.runId],
  );
  const [modeRuns] = await q<any>('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]);

  console.log('[A] 单只 LLM 失败 → PARTIAL', JSON.stringify({
    run: runRow,
    outcomeStatus: outcome.status,
    outcomeLlmCalls: outcome.llmCalls,
    modeRunsDelta: Number(modeRuns.n),
    summary: out.summary,
    failures: out.failures,
    alignment: outItems.map((it: any) => ({
      idx: outItems.indexOf(it),
      stockCode: it.stockCode,
      ok: it.ok,
      category: it.error?.category ?? null,
      errorCode: it.error?.errorCode ?? null,
      message: String(it.error?.message ?? '').slice(0, 80),
      llmCallCount: it.llmCallCount ?? null,
      parseStatus: it.parseStatus ?? null,
    })),
    inputOrder: inputItems.map((i) => i.stockCode),
    outputOrder: outItems.map((i: any) => i.stockCode),
  }));

  // ---------- B. 前置取数失败 → DATA_FETCH，且不影响其余项 ----------
  const badStockId = await addStock('BAD000', '坏代码');
  const fakeReviewId = 900000000 + (Date.now() % 100000);
  const items: any[] = [
    {
      channelId, channelName: '测试渠道', stockId: badStockId, stockCode: 'BAD000', stockName: '坏代码',
      buyRange: '8-9', stopLossRange: '7.5', position: '1成',
      aiSuggest: '', aiReason: '', aiAssessment: null, aiOutcome: null, manualDecision: '', manualNote: '',
    },
    {
      channelId, channelName: '测试渠道', stockId: id398, stockCode: '601398', stockName: '工商银行',
      buyRange: '8-9', stopLossRange: '7.5', position: '1成',
      aiSuggest: '', aiReason: '', aiAssessment: null, aiOutcome: null, manualDecision: '', manualNote: '',
    },
  ];
  const resultsByStockId = new Map<number, any>();
  const beforeB = Number((await q<any>('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]))[0].n);
  // 真实环境中取数失败多来自外部源不可达；这里在 service 边界注入一次确定性失败，
  // 只验证「DATA_FETCH 分支 + 其余项照常」，不伪造 AI 结果。
  const originalPrepare = (stockEvalService as any).prepareChannelHoldingWorkflowItem.bind(stockEvalService);
  (stockEvalService as any).prepareChannelHoldingWorkflowItem = async (kw: string, ...rest: any[]) => {
    if (kw === 'BAD000') throw new Error('取数失败注入：行情源不可达');
    return originalPrepare(kw, ...rest);
  };
  let handled = false;
  try {
    handled = await (reviewService as any).runChannelHoldingViaWorkflow(fakeReviewId, items, userId, resultsByStockId);
  } finally {
    (stockEvalService as any).prepareChannelHoldingWorkflowItem = originalPrepare;
  }
  const afterB = Number((await q<any>('SELECT COUNT(*) AS n FROM ai_mode_runs WHERE id > ?', [modeRunBaseline]))[0].n);
  console.log('[B] 前置取数失败 + 其余项照常', JSON.stringify({
    handled,
    llmCallsDelta: afterB - beforeB,
    items: items.map((it) => ({
      stockCode: it.stockCode,
      aiSuggest: it.aiSuggest,
      aiOutcome: it.aiOutcome,
      aiReason: String(it.aiReason || '').slice(0, 90),
    })),
  }));

  // ---------- 收尾 ----------
  await setSwitch('ai_workflow_enabled', original.total);
  await setSwitch('ai_workflow_rollout_user_ids', original.users);
  await setSwitch('ai_workflow_channel_holding_enabled', original.link);
  const swAfter = await q<any>(
    `SELECT config_key, config_value FROM sys_configs
     WHERE config_key IN ('ai_workflow_enabled','ai_workflow_rollout_user_ids','ai_workflow_channel_holding_enabled')`,
  );
  console.log('[C] 开关复原', JSON.stringify(swAfter));
  await cleanup();
  console.log('[done]');
  await conn.end();
  process.exit(0);
}

main().catch(async (e) => {
  console.error('FAILED', e);
  try {
    if (userId) await cleanup();
    await setSwitch('ai_workflow_enabled', original.total || 'false');
    await setSwitch('ai_workflow_rollout_user_ids', original.users || '');
    await setSwitch('ai_workflow_channel_holding_enabled', original.link || 'false');
  } catch (e2) {
    console.error('cleanup failed', e2);
  }
  process.exit(1);
});
