import 'dotenv/config';
import { and, desc, eq, gt } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initDatabase, getDb } from '../src/config/database.js';
import { aiModes, aiWorkflows, aiWorkflowRuns, aiWorkflowStepRuns, stockPool, stockPrices, sysConfigs } from '../src/db/schema.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';
import { dataFetch } from '../src/modules/data-fetch/index.js';
import { aiModeService, collectPlaceholderIssues } from '../src/modules/data-analysis/providers/aiMode.provider.js';
import { resolveStockEvalRollout, updateWorkflowConfig } from '../src/modules/ai-workflow/rollout.service.js';
import {
  STOCK_EVAL_SECTOR_LINKED_VALUES,
  STOCK_EVAL_STABILIZED_VALUES,
  STOCK_EVAL_SUGGEST_VALUES,
  STOCK_EVAL_VOLUME_CHANGE_VALUES,
} from '../src/constants/stockEval.js';

/**
 * T26：`aiQueryStockEval` 新旧路径逐字段一致性对照（B6）
 *
 * 执行条件（照 breakdown §7.4）：
 *   - 同一交易日：比对前校验两条路径拿到的 marketQuote.dataDate 相同；
 *   - 同模型、同模式、temperature=0（模式温度临时置 0，结束后还原）；
 *   - 同一输入 keyword；每只股票 legacy 1 次、工作流 2 次（第 2 次只做 L4 稳定性，样本按预算裁剪）。
 *
 * 比对分层：
 *   L1 权威字段 严格相等（数值统一 3 位小数，null 与缺失归一）→ 阻断
 *   L2 结构字段 完全相同（顶层 key 集合 / stocks 长度 / 战法维度键 / suggest 枚举）→ 阻断
 *   L3 叙述字段 不比文本相等：占位命中 0 + 非空率 ≥ legacy 95% + 字段数不少于 legacy
 *   L4 第二跑稳定性 工作流第 1 次 vs 第 2 次，只看 L1+L2
 *
 * 开关操作：仅通过 sys_configs（走 T24 的写接口），跑完必须恢复为「关」并打印前后证据。
 * 成本：包裹 aiModeService.run，按 provider 回传的 llmCallCount 统计真实调用次数。
 */

const USER_ID = 1;
/** 冒烟过滤：B6_ONLY=600519 只跑指定样本（全量对照时不设置） */
const ONLY = (process.env.B6_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const OUTPUT_DIR = process.env.B6_OUTPUT_DIR
  || 'd:/project/QZ/stock-sms-system/docs/.trae/documents/b6-compare';

/** 5 只跨行业 + 1 只边界样本（边界在运行时从 stock_pool 里探测，避免写死不存在的停牌股） */
const FIXED_SAMPLES = [
  { keyword: '600519', label: '贵州茅台/白酒消费', edge: false },
  { keyword: '000001', label: '平安银行/银行', edge: false },
  { keyword: '300750', label: '宁德时代/电池新能源', edge: false },
  { keyword: '601899', label: '紫金矿业/有色金属', edge: false },
  { keyword: '002594', label: '比亚迪/汽车', edge: false },
];

/** L4 第二跑样本：预算内只挑 2 只（1 正常 + 1 边界） */
const L4_SAMPLE_LIMIT = 2;

const L3_FIELDS = ['assessment', 'advice', 'reason', 'summary', 'sectorAnalysis', 'trendAnalysis', 'mainForceAnalysis'];

const CONFIG_KEYS = [
  'ai_workflow_enabled',
  'ai_workflow_rollout_user_ids',
  'ai_workflow_stock_eval_v1_enabled',
  'ai_workflow_fallback_policy',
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

// ------------------------------------------------------------------ LLM 成本计量

interface CallStat { calls: number; promptTokens: number; completionTokens: number; costYuan: number }

const COST: Record<string, CallStat> = {};
let currentPhase = 'init';

function statOf(phase: string): CallStat {
  if (!COST[phase]) COST[phase] = { calls: 0, promptTokens: 0, completionTokens: 0, costYuan: 0 };
  return COST[phase];
}

/**
 * 两条路径实际发给 LLM 的请求文本 MD5（key=`phase:keyword`）。
 * 用于证明「同一输入」这个对照前提，不消耗任何 LLM 调用。
 */
const INPUT_HASH: Record<string, string> = {};

/** 包裹 run：按 provider 回传的真实 llmCallCount 计量（旧口径会把多 Agent 只记 1 次） */
function instrumentLlmCost() {
  const original = aiModeService.run.bind(aiModeService);
  (aiModeService as any).run = async (...args: any[]) => {
    const inputText = String((args?.[1] as any)?.input ?? '');
    if (inputText) {
      // 提示词首行固定为「【单只股票测评】请分析以下股票（名称或代码）：<keyword>」，据此归属样本
      const keyword = (/（名称或代码）：(\S+)/.exec(inputText)?.[1] ?? '?').trim();
      INPUT_HASH[`${currentPhase}:${keyword}`] = createHash('md5').update(inputText).digest('hex');
    }
    const result: any = await (original as any)(...args);
    const stat = statOf(currentPhase);
    stat.calls += Math.max(1, Number(result?.llmCallCount ?? 1) || 1);
    stat.promptTokens += Number(result?.run?.promptTokens ?? 0) || 0;
    stat.completionTokens += Number(result?.run?.completionTokens ?? 0) || 0;
    stat.costYuan += Number(result?.run?.costYuan ?? 0) || 0;
    return result;
  };
}

/**
 * 冻结行情快照（对照口径要求「同一交易日、同一行情」）。
 * 盘中逐笔跳动会让两条路径拿到的 price/changePct/volume 不同，提示词里的权威快照也跟着变，
 * 此时 L1 差异与实现无关，纯粹是两次取数时刻不同。这里按 keyword 记住第一次取到的快照，
 * 后续所有阶段复用（每次返回深拷贝，避免共享对象被就地改写），保证对照前提成立。
 */
function freezeMarketSnapshot() {
  const cache = new Map<string, any>();
  const original = stockEvalService.resolveMarketSnapshot.bind(stockEvalService);
  (stockEvalService as any).resolveMarketSnapshot = async (keyword: string) => {
    if (!cache.has(keyword)) cache.set(keyword, await original(keyword));
    const cached = cache.get(keyword);
    return cached && typeof cached === 'object' ? JSON.parse(JSON.stringify(cached)) : cached;
  };
}

/**
 * 冻结日 K 快照（同上，盘中最新收盘价会逐笔变化，战法权威快照的 values.close 随之变化）。
 * legacy 与工作流都经 dataAnalysis.strategy.analyzeBlock 取日K，这里只冻结最底层行情源。
 */
function freezeKlines() {
  const cache = new Map<string, any>();
  const original = (dataFetch.kline as any).getDaily.bind(dataFetch.kline);
  (dataFetch.kline as any).getDaily = async (params: any) => {
    const key = String(params?.code ?? '');
    if (!cache.has(key)) cache.set(key, await original(params));
    return JSON.parse(JSON.stringify(cache.get(key)));
  };
}

// ------------------------------------------------------------------ 比对工具

function isPrimitive(v: unknown): boolean {
  return v === null || v === undefined || ['string', 'number', 'boolean'].includes(typeof v);
}

/** 数值统一 3 位小数；null / 空串 / 非有限数一律归一为 null（「null 与缺失归一」） */
function normNum(v: unknown, digits = 3): string | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n.toFixed(digits);
}

function normStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

function normJson(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function isDateKey(key: string): boolean {
  return /date/i.test(key);
}

/** L1：权威字段（严格相等） */
function l1Snapshot(resp: any): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const quote = resp?.marketQuote ?? {};
  const holder = resp?.holderInfo ?? {};
  const margin = resp?.marginInfo ?? {};
  const parsed = resp?.parsed ?? {};

  for (const [key, value] of Object.entries(quote)) {
    if (isPrimitive(value)) out[`marketQuote.${key}`] = isDateKey(key) ? normStr(value) : normNum(value);
  }
  out['parsed.code'] = normStr(parsed.code);
  out['parsed.name'] = normStr(parsed.name);

  for (const [key, value] of Object.entries(holder ?? {})) {
    if (isPrimitive(value)) out[`holderInfo.${key}`] = isDateKey(key) ? normStr(value) : normNum(value);
  }
  for (const [key, value] of Object.entries(margin ?? {})) {
    if (isPrimitive(value)) out[`marginInfo.${key}`] = isDateKey(key) ? normStr(value) : normNum(value);
  }

  const strategy = Array.isArray(parsed.strategyAnalysis) ? parsed.strategyAnalysis : [];
  out['strategyAnalysis.count'] = String(strategy.length);
  for (const item of strategy) {
    const dim = String(item?.dimension ?? '?');
    out[`strategyAnalysis.${dim}.signal`] = normStr(item?.signal);
    out[`strategyAnalysis.${dim}.values`] = normJson(item?.values);
  }
  return out;
}

/** legacy 顶层字段（结构基准）；工作流只允许在此之上追加 B5 约定的 3 个字段 */
const LEGACY_KEYS = [
  'bundle', 'holderInfo', 'keyword', 'marginInfo', 'marketQuote', 'parseMessage',
  'parseOk', 'parsed', 'result', 'usedAiMode', 'usedAiModel',
];
const WORKFLOW_EXTRA_KEYS = ['fallbackUsed', 'workflowRunId', 'workflowRunNo'];

/** 枚举字段与合法值（L2 只校验「落在允许集合内」，不要求两条路径取值相同——取值属模型判断） */
const ENUM_SPEC: Array<[string, readonly string[]]> = [
  ['suggest', STOCK_EVAL_SUGGEST_VALUES],
  ['volumeChange', STOCK_EVAL_VOLUME_CHANGE_VALUES],
  ['sectorLinked', STOCK_EVAL_SECTOR_LINKED_VALUES],
  ['priceStabilized', STOCK_EVAL_STABILIZED_VALUES],
];

/** L2 结构：顶层字段集合（按「legacy 子集 + 白名单新增」判定）、stocks 长度、战法维度键 */
function l2Structure(resp: any): Record<string, string> {
  const parsed = resp?.parsed ?? {};
  const strategy = Array.isArray(parsed.strategyAnalysis) ? parsed.strategyAnalysis : [];
  const keys = Object.keys(resp ?? {}).sort();
  const extra = keys.filter((k) => !LEGACY_KEYS.includes(k));
  return {
    stocksLen: String(Array.isArray(resp?.bundle?.stocks) ? resp.bundle.stocks.length : parsed ? 1 : 0),
    strategyDims: strategy.map((item: any) => String(item?.dimension ?? '')).sort().join(','),
    topKeysMissing: LEGACY_KEYS.filter((k) => !keys.includes(k)).sort().join(','),
    topKeysExtraUnexpected: extra.filter((k) => !WORKFLOW_EXTRA_KEYS.includes(k)).sort().join(','),
  };
}

/** 枚举成员合法性：返回越界字段清单（null/空串视为缺失、可接受） */
function enumInvalidOf(resp: any): string[] {
  const parsed = resp?.parsed ?? {};
  return ENUM_SPEC
    .filter(([field, allowed]) => {
      const value = parsed[field];
      if (value == null || String(value).trim() === '') return false;
      return !(allowed as readonly string[]).includes(value);
    })
    .map(([field, allowed]) => `${field}=${parsed[field]}(允许:${allowed.join('/')})`);
}

/** 枚举/判定类字段的取值差异（属模型判断差异，非阻断） */
const JUDGEMENT_FIELDS = ['suggest', 'volumeChange', 'sectorLinked', 'priceStabilized'];

interface L3Stat {
  nonEmpty: number;
  total: number;
  rate: number;
  placeholderHits: number;
  placeholderTargets: string[];
  fieldCount: number;
}

/** L3：叙述字段（不比文本，只看非空率 / 占位命中 / 字段数） */
function l3Snapshot(resp: any): L3Stat {
  const parsed = resp?.parsed ?? {};
  const texts: string[] = [];
  for (const key of L3_FIELDS) texts.push(String(parsed[key] ?? ''));
  const roleViews = parsed.roleViews;
  if (roleViews && typeof roleViews === 'object') {
    for (const value of Object.values(roleViews)) texts.push(String(value ?? ''));
  }
  const nonEmpty = texts.filter((t) => t.trim() && t.trim() !== 'null' && t.trim() !== 'undefined').length;
  const issues = collectPlaceholderIssues({ stocks: [parsed] });
  return {
    nonEmpty,
    total: texts.length,
    rate: texts.length ? nonEmpty / texts.length : 1,
    placeholderHits: issues.length,
    placeholderTargets: issues.map((i) => i.target),
    fieldCount: Object.keys(parsed).length,
  };
}

type DiffType = 'numeric_precision' | 'missing_field' | 'wording' | 'logic_fork' | 'model_output_variance';

interface DiffItem {
  layer: 'L1' | 'L2' | 'L3';
  path: string;
  legacy: string | null;
  workflow: string | null;
  type: DiffType;
  note: string;
}

/**
 * 差异分类：精度 / 缺失 / 措辞 / 逻辑分叉 / 模型输出噪声
 * 注意：stocksLen 是「模型输出条数」，同一输入下会随机波动（实测同 MD5 输入下 1 只/7 只混合出现），
 * 不能按数值精度或实现分叉判，单独归为 model_output_variance；结构键集合不一致才是逻辑分叉。
 */
function classifyDiff(path: string, legacyValue: string | null, workflowValue: string | null): { type: DiffType; note: string } {
  if (path === 'stocksLen') {
    return {
      type: 'model_output_variance',
      note: '模型输出股票条数随机（同一请求文本下会 1/多只混合返回，两路径同等复现），非实现分叉',
    };
  }
  if (path === 'strategyDims' || path.startsWith('topKeys')) {
    return { type: 'logic_fork', note: '结构分叉：顶层字段集合/战法维度键不一致' };
  }
  if (legacyValue !== null && workflowValue !== null) {
    const a = Number(legacyValue);
    const b = Number(workflowValue);
    // 6 位代码（code/股票代码）虽可转数值，但不是计量数值，不能按精度归因
    const looksLikeCode = /^\d{6}$/.test(legacyValue) || /^\d{6}$/.test(workflowValue);
    if (Number.isFinite(a) && Number.isFinite(b) && !looksLikeCode) {
      return { type: 'numeric_precision', note: '数值口径/四舍五入差异（3 位小数归一后仍不等）' };
    }
    return { type: 'wording', note: '文本/枚举取值差异' };
  }
  if (path.includes('strategy')) {
    return { type: 'logic_fork', note: '一侧缺失战法结构字段（回写/契约链路分叉）' };
  }
  return { type: 'missing_field', note: '一侧字段缺失/null，另一侧有值' };
}

function diffSnapshots(
  layer: 'L1' | 'L2',
  legacy: Record<string, string | null>,
  workflow: Record<string, string | null>,
): DiffItem[] {
  const diffs: DiffItem[] = [];
  const keys = new Set([...Object.keys(legacy), ...Object.keys(workflow)]);
  for (const key of [...keys].sort()) {
    const a = legacy[key] ?? null;
    const b = workflow[key] ?? null;
    if (a === b) continue;
    const { type, note } = classifyDiff(key, a, b);
    diffs.push({ layer, path: key, legacy: a, workflow: b, type, note });
  }
  return diffs;
}

// ------------------------------------------------------------------ DB / 配置

async function readConfig(key: string): Promise<string | null> {
  const db = getDb();
  const rows = await db.select().from(sysConfigs).where(eq(sysConfigs.configKey, key)).limit(1);
  return rows.length ? String(rows[0].configValue ?? '') : null;
}

async function applyConfig(pairs: Array<[string, string]>): Promise<void> {
  for (const [key, value] of pairs) await updateWorkflowConfig(key, value);
}

async function restoreConfigs(originals: Map<string, string | null>): Promise<void> {
  const db = getDb();
  for (const [key, value] of originals) {
    if (value === null) {
      // 原本不存在该行 → 删除本轮写入，恢复到「缺失=默认关」语义
      await db.delete(sysConfigs).where(eq(sysConfigs.configKey, key));
    } else {
      await db.update(sysConfigs).set({ configValue: value, updatedAt: new Date() } as any)
        .where(eq(sysConfigs.configKey, key));
    }
  }
}

async function printConfigEvidence(title: string) {
  const db = getDb();
  const rows = await db.select().from(sysConfigs);
  const aiRowKeys = rows.map((r) => String(r.configKey))
    .filter((k) => k.startsWith('ai_workflow_'))
    .sort();
  const picked = aiRowKeys.map((k) => {
    const row = rows.find((r) => String(r.configKey) === k)!;
    return `${k}=${row.configValue === '' ? "''" : row.configValue}`;
  });
  console.log(`  [${title}] ${picked.join(' | ') || '(无 ai_workflow_* 配置行)'}`);
}

/** 工作流定义必须存在 */
async function requireWorkflow(): Promise<number> {
  const db = getDb();
  const list = await db.select().from(aiWorkflows)
    .where(and(eq(aiWorkflows.workflowKey, 'stock_eval_v1'), eq(aiWorkflows.status, 'PUBLISHED'))).limit(1);
  if (!list.length) throw new Error('stock_eval_v1 未发布，请先执行 npm run migrate:ai-workflow');
  return Number(list[0].id);
}

async function runStats(workflowId: number): Promise<{ count: number; maxId: number }> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflowId));
  return { count: rows.length, maxId: rows.reduce((max, r) => Math.max(max, Number(r.id)), 0) };
}

async function latestRun(workflowId: number) {
  const db = getDb();
  const rows = await db.select().from(aiWorkflowRuns)
    .where(eq(aiWorkflowRuns.workflowId, workflowId))
    .orderBy(desc(aiWorkflowRuns.id)).limit(1);
  return rows[0] ?? null;
}

/** 清理本轮产生的 run（返回删除条数，便于日志按实际口径打印） */
async function cleanupRuns(workflowId: number, startMaxId: number): Promise<number> {
  const db = getDb();
  const rows = await db.select({ id: aiWorkflowRuns.id }).from(aiWorkflowRuns)
    .where(and(eq(aiWorkflowRuns.workflowId, workflowId), gt(aiWorkflowRuns.id, startMaxId)));
  for (const row of rows) {
    await db.delete(aiWorkflowStepRuns).where(eq(aiWorkflowStepRuns.runId, Number(row.id)));
    await db.delete(aiWorkflowRuns).where(eq(aiWorkflowRuns.id, Number(row.id)));
  }
  return rows.length;
}

// ------------------------------------------------------------------ 边界样本探测

/**
 * 边界样本：优先找「stock_pool 有、stock_prices 无本地快照」且实时行情取不到的股票；
 * 取不到时退化为「本地无快照」样本，并在报告里标明实际触发的是哪一类数据缺失。
 */
async function discoverEdgeSample(): Promise<{ keyword: string; label: string; edgeNote: string }> {
  const db = getDb();
  const poolRows = await db.select({ code: stockPool.stockCode, name: stockPool.stockName })
    .from(stockPool).where(and(eq(stockPool.userId, USER_ID), eq(stockPool.securityType, 'STOCK')));
  const priceRows = await db.select({ code: stockPrices.stockCode }).from(stockPrices);
  const priced = new Set(priceRows.map((r) => String(r.code)));
  const candidates = poolRows.filter((r) => !priced.has(String(r.code)));

  for (const candidate of candidates.slice(0, 6)) {
    const snapshot = await stockEvalService.resolveMarketSnapshot(String(candidate.code));
    if (snapshot.identity && !snapshot.quote) {
      return {
        keyword: String(candidate.code),
        label: `${candidate.name}/${candidate.code} 停牌或行情缺失`,
        edgeNote: 'identity 可解析但 quote=null（权威行情缺失边界）',
      };
    }
  }
  if (candidates.length) {
    const first = candidates[0];
    return {
      keyword: String(first.code),
      label: `${first.name}/${first.code} 本地无行情快照`,
      edgeNote: 'stock_pool 有记录但 stock_prices 无本地快照（实时源仍可用，属弱边界）',
    };
  }
  throw new Error('stock_pool 中找不到可用的边界样本，请补足股池后重跑');
}

const retries: Array<{ keyword: string; phase: string; attempt: number; stocksLen: number }> = [];

/**
 * 取样规则：单股输入应返回恰好 1 只股票。
 * 实测模型偶发幻觉（把融资余额数字当股票代码拼出多只），两条路径同等容忍，
 * 属样本数据质量问题而非实现分叉——因此重取一次，避免用坏样本判定一致性。
 */
async function queryWithValidOutput(keyword: string, phase: string): Promise<any> {
  let last: any = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    last = await stockEvalService.query({ keyword } as any, USER_ID);
    const stocksLen = Array.isArray(last?.bundle?.stocks) ? last.bundle.stocks.length : -1;
    if (stocksLen === 1) return last;
    retries.push({ keyword, phase, attempt, stocksLen });
    console.log(`    ! ${keyword} 模型返回 ${stocksLen} 只股票（单股输入应为 1），已重取（第 ${attempt} 次）`);
  }
  return last;
}

// ------------------------------------------------------------------ 主流程

async function main() {
  await initDatabase();
  instrumentLlmCost();
  freezeMarketSnapshot();
  freezeKlines();

  const workflowId = await requireWorkflow();
  const mode = await stockEvalService.resolveStockEvalAiMode({ requireEnabled: true });
  const model = await stockEvalService.resolveStockEvalAiModel();
  const db = getDb();

  // 记录配置与模式温度原值（温度统一置 0 以满足「同温度」条件）
  const originals = new Map<string, string | null>();
  for (const key of CONFIG_KEYS) originals.set(key, await readConfig(key));
  const modeRows = await db.select().from(aiModes).where(eq(aiModes.id, Number(mode.id))).limit(1);
  const originalTemperature = modeRows[0]?.temperature != null ? String(modeRows[0].temperature) : null;

  section('0. 前置：默认必须为关 + 环境基本信息');
  console.log(`  workflowId=${workflowId}；模式=${mode.id}/${mode.modeName}；模型=${model.id}/${model.modelName}`);
  const defaultDecision = await resolveStockEvalRollout(USER_ID);
  check(!defaultDecision.useWorkflow && defaultDecision.reason === 'workflow_disabled',
    `默认态（未开启灰度）走旧路径（${defaultDecision.reason}）`);
  await printConfigEvidence('前置原值');
  console.log(`  模式温度原值=${originalTemperature ?? '(null)'} → 对照期间置 0`);

  const edge = await discoverEdgeSample();
  console.log(`  边界样本：${edge.label} — ${edge.edgeNote}`);

  const samples = [
    ...FIXED_SAMPLES.map((s) => ({ ...s, edgeNote: '常规样本' })),
    { keyword: edge.keyword, label: edge.label, edge: true, edgeNote: edge.edgeNote },
  ];

  // B6_ONLY=600519,000001 可在一位/几只样本上先冒烟，避免一次性烧掉全部 LLM 预算
  const runSamples = ONLY.length ? samples.filter((s) => ONLY.includes(s.keyword)) : samples;
  if (!runSamples.length) throw new Error(`B6_ONLY 过滤后无样本：${ONLY.join(',')}`);
  const statsBefore = await runStats(workflowId);
  const results: Record<string, any> = { legacy: {}, workflow1: {}, workflow2: {} };

  try {
    // 统一温度：模式侧置 0（工作流节点 seed 已固定 temperature=0）
    await db.update(aiModes).set({ temperature: '0' } as any).where(eq(aiModes.id, Number(mode.id)));

    // ---------- Phase A：legacy（总开关关） ----------
    section('1. Phase A：legacy 路径（ai_workflow_enabled=false）');
    currentPhase = 'legacy';
    await applyConfig([['ai_workflow_enabled', 'false']]);
    for (const sample of runSamples) {
      const decision = await resolveStockEvalRollout(USER_ID);
      try {
        const response = await queryWithValidOutput(sample.keyword, 'legacy');
        results.legacy[sample.keyword] = response;
        console.log(`  - ${sample.keyword} ${sample.label}：分流=${decision.reason}，parseOk=${response.parseOk}，dataDate=${response.marketQuote?.dataDate ?? 'null'}`);
      } catch (error: any) {
        results.legacy[sample.keyword] = { error: error?.message || String(error) };
        console.log(`  - ${sample.keyword} ${sample.label}：legacy 抛错 ${error?.message || error}`);
      }
    }

    // ---------- Phase B：工作流（开关全开 + fail_fast，避免回落掩盖差异） ----------
    section('2. Phase B：工作流路径（开关全开，fallback_policy=fail_fast）');
    currentPhase = 'workflow1';
    await applyConfig([
      ['ai_workflow_enabled', 'true'],
      ['ai_workflow_rollout_user_ids', '*'],
      ['ai_workflow_stock_eval_v1_enabled', 'true'],
      ['ai_workflow_fallback_policy', 'fail_fast'],
    ]);
    console.log(`  分流判定=${JSON.stringify(await resolveStockEvalRollout(USER_ID))}`);
    for (const sample of runSamples) {
      try {
        const response = await queryWithValidOutput(sample.keyword, 'workflow1');
        results.workflow1[sample.keyword] = response;
        const run = await latestRun(workflowId);
        console.log(`  - ${sample.keyword} ${sample.label}：workflowRunId=${(response as any).workflowRunId}，parseOk=${response.parseOk}，run.status=${run?.status}，llm_calls=${run?.llmCalls}`);
      } catch (error: any) {
        results.workflow1[sample.keyword] = { error: error?.message || String(error) };
        const run = await latestRun(workflowId);
        console.log(`  - ${sample.keyword} ${sample.label}：工作流抛错 ${error?.message || error}（run.status=${run?.status}，code=${run?.errorCode}）`);
      }
    }

    // ---------- Phase B2：第二跑（L4） ----------
    section('3. Phase B2：工作流第二跑（L4 稳定性，按预算取 2 只）');
    currentPhase = 'workflow2';
    const l4Samples = runSamples.slice(0, L4_SAMPLE_LIMIT);
    for (const sample of l4Samples) {
      try {
        const response = await queryWithValidOutput(sample.keyword, 'workflow2');
        results.workflow2[sample.keyword] = response;
        console.log(`  - ${sample.keyword} 第二跑：workflowRunId=${(response as any).workflowRunId}，parseOk=${response.parseOk}`);
      } catch (error: any) {
        results.workflow2[sample.keyword] = { error: error?.message || String(error) };
        console.log(`  - ${sample.keyword} 第二跑抛错 ${error?.message || error}`);
      }
    }

    // ---------- 比对 ----------
    section('4. 分层比对（L1 严格 / L2 结构 / L3 非空率 / L4 稳定性）');
    const allDiffs: DiffItem[] = [];
    const infoDiffs: any[] = [];
    const matrix: any[] = [];
    for (const sample of runSamples) {
      const legacy = results.legacy[sample.keyword];
      const wf1 = results.workflow1[sample.keyword];
      const legacyL1 = l1Snapshot(legacy);
      const wfL1 = l1Snapshot(wf1);
      const l1Diffs = diffSnapshots('L1', legacyL1, wfL1);
      const legacyL2 = l2Structure(legacy);
      const wfL2 = l2Structure(wf1);
      const l2Diffs = diffSnapshots('L2', legacyL2 as any, wfL2 as any);
      // 枚举合法性只对工作流侧硬性要求；legacy 的历史宽松（模型原文透出）仅记录
      const wfEnumInvalid = enumInvalidOf(wf1);
      const legacyEnumInvalid = enumInvalidOf(legacy);
      // 判定类取值差异（suggest/volumeChange…）属模型判断，单列不计入阻断
      for (const field of JUDGEMENT_FIELDS) {
        const a = normStr(legacy?.parsed?.[field]);
        const b = normStr(wf1?.parsed?.[field]);
        if (a !== b) {
          infoDiffs.push({
            path: `parsed.${field}`,
            legacy: a,
            workflow: b,
            note: '模型判断差异（同温度下仍为采样/多 Agent 汇总差异，非实现分叉）',
          });
        }
      }

      const legacyL3 = l3Snapshot(legacy);
      const wfL3 = l3Snapshot(wf1);

      const l1Pass = l1Diffs.length === 0;
      const l2Pass = l2Diffs.length === 0 && wfEnumInvalid.length === 0;
      const l3Pass = wfL3.placeholderHits === 0
        && wfL3.rate >= legacyL3.rate * 0.95
        && wfL3.fieldCount >= legacyL3.fieldCount;
      const dataDateMatch = legacy?.marketQuote?.dataDate === wf1?.marketQuote?.dataDate;
      // 「同一输入」前提：两条路径实际发给 LLM 的请求文本必须字节相同（不消耗 LLM）
      const hashLegacy = INPUT_HASH[`legacy:${sample.keyword}`] ?? null;
      const hashWorkflow = INPUT_HASH[`workflow1:${sample.keyword}`] ?? null;
      const inputHashSame = hashLegacy !== null && hashLegacy === hashWorkflow;

      allDiffs.push(...l1Diffs, ...l2Diffs);
      matrix.push({
        keyword: sample.keyword,
        label: sample.label,
        edge: sample.edge,
        l1Pass, l1DiffCount: l1Diffs.length,
        l2Pass, l2DiffCount: l2Diffs.length,
        l2EnumInvalid: wfEnumInvalid,
        legacyEnumOutOfRange: legacyEnumInvalid,
        inputHashSame,
        inputHash: hashLegacy,
        l3Pass,
        legacyL3: { rate: legacyL3.rate, nonEmpty: legacyL3.nonEmpty, total: legacyL3.total, fields: legacyL3.fieldCount },
        wfL3: { rate: wfL3.rate, nonEmpty: wfL3.nonEmpty, total: wfL3.total, fields: wfL3.fieldCount, placeholder: wfL3.placeholderHits },
        dataDateMatch,
        legacyDataDate: legacy?.marketQuote?.dataDate ?? null,
        wfDataDate: wf1?.marketQuote?.dataDate ?? null,
      });

      console.log(`  ${sample.keyword}: L1 ${l1Pass ? 'PASS' : `FAIL(${l1Diffs.length})`} / L2 ${l2Pass ? 'PASS' : `FAIL(${l2Diffs.length}+${wfEnumInvalid.length})`} / L3 ${l3Pass ? 'PASS' : 'FAIL'}（旧非空率 ${(legacyL3.rate * 100).toFixed(1)}% → 新 ${(wfL3.rate * 100).toFixed(1)}%，占位 ${wfL3.placeholderHits}，dataDate ${dataDateMatch ? '一致' : '不一致'}，请求文本 MD5 ${inputHashSame ? '相同' : '不同'}）`);
      if (legacyEnumInvalid.length) console.log(`    legacy 枚举越界（历史宽松，记录不阻断）：${legacyEnumInvalid.join(' | ')}`);
      check(inputHashSame, `${sample.keyword} 两条路径请求文本 MD5 相同（同一输入前提）`, { legacy: hashLegacy, workflow: hashWorkflow });
      check(dataDateMatch, `${sample.keyword} 同一行情窗口（dataDate 一致）`);
      check(l1Pass, `${sample.keyword} L1 权威字段 100% 一致`, l1Diffs);
      check(l2Pass, `${sample.keyword} L2 结构字段一致 + 枚举合法`, { l2Diffs, wfEnumInvalid });
      check(l3Pass, `${sample.keyword} L3 非空率/占位通过`, { legacyL3, wfL3 });
    }

    // ---------- L4 ----------
    section('5. L4：工作流第二跑稳定性（只看 L1+L2）');
    const l4Rows: any[] = [];
    for (const sample of l4Samples) {
      const first = results.workflow1[sample.keyword];
      const second = results.workflow2[sample.keyword];
      const l1Diff = diffSnapshots('L1', l1Snapshot(first), l1Snapshot(second));
      const l2Diff = diffSnapshots('L2', l2Structure(first) as any, l2Structure(second) as any);
      const stable = l1Diff.length === 0 && l2Diff.length === 0;
      const hashFirst = INPUT_HASH[`workflow1:${sample.keyword}`] ?? null;
      const hashSecond = INPUT_HASH[`workflow2:${sample.keyword}`] ?? null;
      const inputHashSame = hashFirst !== null && hashFirst === hashSecond;
      l4Rows.push({ keyword: sample.keyword, stable, l1Diff, l2Diff, inputHashSame });
      if (l1Diff.length || l2Diff.length) allDiffs.push(...l1Diff, ...l2Diff);
      console.log(`  ${sample.keyword}: ${stable ? 'PASS' : `FAIL（L1 ${l1Diff.length} / L2 ${l2Diff.length}）`}｜两跑请求文本 MD5 ${inputHashSame ? '相同' : '不同'}`);
      check(stable, `${sample.keyword} 第二跑 L1+L2 稳定`, { l1Diff, l2Diff });
    }

    // ---------- 顶层 key 集合（预期新增 3 个 workflow 字段） ----------
    section('6. 顶层结构差异（预期内新增字段单独列出）');
    for (const sample of runSamples) {
      const legacyKeys = Object.keys(results.legacy[sample.keyword] ?? {}).sort();
      const wfKeys = Object.keys(results.workflow1[sample.keyword] ?? {}).sort();
      const missing = LEGACY_KEYS.filter((k) => !wfKeys.includes(k));
      const extra = wfKeys.filter((k) => !LEGACY_KEYS.includes(k)).sort();
      console.log(`  ${sample.keyword}: legacy keys=${legacyKeys.length}，workflow keys=${wfKeys.length}，缺失=[${missing.join(',')}]，新增=[${extra.join(',')}]`);
      check(missing.length === 0, `${sample.keyword} 工作流未丢失 legacy 顶层字段`, missing);
      check(extra.every((k) => WORKFLOW_EXTRA_KEYS.includes(k)), `${sample.keyword} 新增字段仅限 B5 约定 3 个`, extra);
    }

    // ---------- result 字段形态（前端依赖点） ----------
    section('7. result 字段形态（前端 AiStockAnalyzer 依赖 result.run / result.responseLog）');
    for (const sample of runSamples.slice(0, 2)) {
      const legacyResult = (results.legacy[sample.keyword] ?? {}).result;
      const wfResult = (results.workflow1[sample.keyword] ?? {}).result;
      const note = `legacy result=${legacyResult ? `{run.status=${legacyResult?.run?.status}, responseLog.len=${String(legacyResult?.responseLog ?? '').length}}` : 'null'} / workflow result=${wfResult == null ? 'null' : JSON.stringify(Object.keys(wfResult))}`;
      console.log(`  ${sample.keyword}: ${note}`);
      check(legacyResult != null, `${sample.keyword} legacy result 非空`);
      check(wfResult != null, `${sample.keyword} workflow result 非空（缺失即前端丢失原始文本回退）`);
    }

    // ---------- 汇总 ----------
    section('8. 汇总');
    const l1PassCount = matrix.filter((m) => m.l1Pass).length;
    const l2PassCount = matrix.filter((m) => m.l2Pass).length;
    const l3PassCount = matrix.filter((m) => m.l3Pass).length;
    const l4PassCount = l4Rows.filter((r) => r.stable).length;
    console.log(`  L1 ${l1PassCount}/${matrix.length}，L2 ${l2PassCount}/${matrix.length}，L3 ${l3PassCount}/${matrix.length}，L4 ${l4PassCount}/${l4Rows.length}`);
    console.log(`  占位命中总数（工作流）：${matrix.reduce((sum, m) => sum + m.wfL3.placeholder, 0)}`);
    console.log(`  取样重取次数：${retries.length}（单股输入返回多只/零只股票视为坏样本）`);
    const diffTypeCount = allDiffs.reduce((acc: any, d) => { acc[d.type] = (acc[d.type] ?? 0) + 1; return acc; }, {});
    console.log(`  差异清单条数：${allDiffs.length}（按类型：${JSON.stringify(diffTypeCount)}）`);
    for (const diff of allDiffs) {
      console.log(`    - [${diff.layer}/${diff.type}] ${diff.path}: legacy=${diff.legacy} → workflow=${diff.workflow}｜${diff.note}`);
    }
    const hasLogicFork = allDiffs.some((d) => d.type === 'logic_fork');
    const hasNumericOrMissing = allDiffs.some((d) => d.type === 'numeric_precision' || d.type === 'missing_field');
    console.log(`  差异定性：逻辑分叉 ${hasLogicFork ? '存在' : '0 条'}，数值精度/缺失 ${hasNumericOrMissing ? '存在' : '0 条'}，其余均为模型输出噪声`);
    console.log(`  判定值差异（非阻断，属模型判断）：${infoDiffs.length} 条`);
    for (const diff of infoDiffs) {
      console.log(`    ~ ${diff.path}: legacy=${diff.legacy} → workflow=${diff.workflow}｜${diff.note}`);
    }

    // 成本
    section('9. LLM 成本（真实回传口径）');
    let totalCalls = 0;
    for (const [phase, stat] of Object.entries(COST)) {
      console.log(`  ${phase}: calls=${stat.calls}，prompt=${stat.promptTokens}，completion=${stat.completionTokens}，cost=¥${stat.costYuan.toFixed(6)}`);
      totalCalls += stat.calls;
    }
    console.log(`  合计真实 LLM 调用 ${totalCalls} 次（legacy ${COST.legacy?.calls ?? 0} + 工作流 ${COST.workflow1?.calls ?? 0} + 第二跑 ${COST.workflow2?.calls ?? 0}）`);

    // 落盘（不进 git：输出目录在 docs/.trae 下）
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const payload = {
      generatedAt: new Date().toISOString(),
      workflowId, modeId: Number(mode.id), modelId: Number(model.id), userRuleUserId: USER_ID,
      edgeSample: edge,
      matrix, l4: l4Rows, diffs: allDiffs, infoDiffs, retries, cost: COST,
      summary: { l1: `${l1PassCount}/${matrix.length}`, l2: `${l2PassCount}/${matrix.length}`, l3: `${l3PassCount}/${matrix.length}`, l4: `${l4PassCount}/${l4Rows.length}`, pass: passed, fail: failed },
    };
    const file = join(OUTPUT_DIR, `compare-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(payload, null, 2), 'utf-8');
    console.log(`\n  对照 JSON 已写入：${file}`);
  } finally {
    // ---------- 恢复：先还原配置，再还原模式温度 ----------
    section('10. 收尾：恢复灰度开关为「关」并给出证据');
    await restoreConfigs(originals);
    if (originalTemperature !== null) {
      await db.update(aiModes).set({ temperature: originalTemperature } as any)
        .where(eq(aiModes.id, Number(mode.id)));
    } else {
      await db.update(aiModes).set({ temperature: null } as any)
        .where(eq(aiModes.id, Number(mode.id)));
    }
    await printConfigEvidence('恢复后');
    const finalDecision = await resolveStockEvalRollout(USER_ID);
    console.log(`  最终分流判定=${JSON.stringify(finalDecision)}`);
    check(!finalDecision.useWorkflow, '收尾：最终态为「关」→ 走旧路径');
    const deletedRuns = await cleanupRuns(workflowId, statsBefore.maxId);
    const after = await runStats(workflowId);
    console.log(`  本轮 run 清理：删除本轮新增 ${deletedRuns} 条；现存 ${statsBefore.count} → ${after.count}（基线为历史 run 数）`);
  }

  section('结果');
  console.log(`PASS ${passed} / FAIL ${failed}`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('对照脚本执行失败:', error);
  process.exit(1);
});
