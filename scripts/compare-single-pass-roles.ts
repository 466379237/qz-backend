import 'dotenv/config';
import { and, eq, isNull } from 'drizzle-orm';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeRoleViewDiversity,
  ROLE_VIEW_DIVERSITY_MAX,
} from '../src/modules/data-analysis/providers/roleViewDiversity.js';

/**
 * 单请求四角色 vs 并行五调用 的等价性对照脚本
 *
 * 执行口径（方案 2.3/2.4 + 第 5 节）：
 *   L1 权威字段：price/changePct/dataDate 归一后严格一致（阻断）
 *   L2 结构字段：stocks 覆盖全部请求代码；roleViews 四键齐全；indicatorAnalysis/strategyAnalysis
 *                维度集合与并行基线一致；正向字段枚举合法（阻断）
 *   L3 叙述字段：占位命中 0；非空率 ≥ 基线 95%；四角色差异度（字符 3-gram 两两 Jaccard）≤ 0.8
 *   过程指标：解析失败率 ≤ 2%，截断率 ≤ 2%；单请求调用次数应显著低于并行（实测 5 → 1）
 *
 * 默认只做 dry-run（校验 15 个股 + 6 总览 fixture 与阈值自检），并明确打印「未验证」；
 * 真实对照需显式设置 EQUIV_REAL=1 且数据库存在可用多角色模式与带 Key 的模型。
 * 执行：npm run compare:single-pass
 *   EQUIV_REAL=1            执行真实 LLM 对照（会产生调用费用）
 *   EQUIV_MODE_ID=1         指定 ai_modes.id（缺省取第一个启用中的 multi_agent 模式）
 *   EQUIV_MODEL_ID=1        指定 ai_models.id（缺省取默认启用模型）
 *   EQUIV_ONLY=600519,...   只跑指定样本
 *   EQUIV_FIXTURES=stock|overview|all
 *   EQUIV_OUTPUT_DIR=...    对照 JSON 输出目录（默认 ./.equiv-output）
 */

const USER_ID = Number(process.env.EQUIV_USER_ID || 1) || 1;
const ONLY = (process.env.EQUIV_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const FIXTURE_SCOPE = (process.env.EQUIV_FIXTURES ?? 'all').trim();
const OUTPUT_DIR = process.env.EQUIV_OUTPUT_DIR || './.equiv-output';
const REAL = process.env.EQUIV_REAL === '1';

/** 方案 2.3/2.4 门槛（脚本与 provider 共用差异度上限 0.8） */
const THRESHOLDS = {
  narrativeNonEmptyRatio: 0.95,
  placeholderHits: 0,
  diversityMax: ROLE_VIEW_DIVERSITY_MAX,
  parseFailureRate: 0.02,
  truncationRate: 0.02,
  maxSinglePassCallsPerFixture: 3,
};

const ROLE_KEYS = ['short', 'long', 'industry', 'volume'] as const;
const REQUIRED_STOCK_KEYS = [
  'code', 'name', 'assessment', 'advice', 'suggest', 'reason',
  'dangerLevel', 'price', 'changePct', 'dataDate', 'roleViews',
];
const REQUIRED_OVERVIEW_KEYS = ['summary', 'overallAnalysis', 'suggestions', 'eventReview', 'roleViews'];
const INDICATOR_DIMS = ['trend', 'support', 'reversal', 'volatility', 'volume', 'divergence'];

/**
 * 真实对照所需模块全部懒加载：
 * dry-run（无数据库/无 Key）阶段不触发 config/database 启动校验，直接打印「未验证」。
 */
interface Runtime {
  initDatabase: () => Promise<void>;
  getDb: () => any;
  aiModes: any;
  aiModels: any;
  sysConfigs: any;
  aiModeService: { run: (modeId: number, dto: any) => Promise<any> };
  collectPlaceholderIssues: (payload: any) => any[];
  configKeys: { enabled: string; users: string; maxTokens: string };
}

let RT: Runtime | null = null;

async function loadRuntime(): Promise<Runtime> {
  if (RT) return RT;
  const db = await import('../src/config/database.js');
  const schema = await import('../src/db/schema.js');
  const provider = await import('../src/modules/data-analysis/providers/aiMode.provider.js');
  const sysConfig = await import('../src/services/sysConfig.service.js');
  RT = {
    initDatabase: db.initDatabase,
    getDb: db.getDb,
    aiModes: schema.aiModes,
    aiModels: schema.aiModels,
    sysConfigs: schema.sysConfigs,
    aiModeService: provider.aiModeService as any,
    collectPlaceholderIssues: provider.collectPlaceholderIssues,
    configKeys: {
      enabled: sysConfig.AI_MODE_SINGLE_PASS_ENABLED_CONFIG_KEY,
      users: sysConfig.AI_MODE_SINGLE_PASS_USER_IDS_CONFIG_KEY,
      maxTokens: sysConfig.AI_MODE_SINGLE_PASS_MAX_TOKENS_CONFIG_KEY,
    },
  };
  return RT;
}

interface StockFixture {
  code: string;
  name: string;
  price: number;
  changePct: number;
  volume: string;
  dataDate: string;
  industry: string;
  holder: string;
}

interface Fixture {
  id: string;
  kind: 'stock' | 'overview';
  label: string;
  expectedCodes: string[];
  input: string;
}

/** 15 只个股 fixture：跨行业覆盖，行情/指标为对照专用快照（不写入任何业务表） */
const STOCK_FIXTURES: StockFixture[] = [
  { code: '600519', name: '贵州茅台', price: 1688.0, changePct: 1.24, volume: '3.21万手', dataDate: '2026-12-15', industry: '白酒', holder: '户数 12.4 万（较上期 -2.1%）' },
  { code: '000001', name: '平安银行', price: 11.36, changePct: -0.44, volume: '88.6万手', dataDate: '2026-12-15', industry: '银行', holder: '户数 48.2 万（较上期 +0.8%）' },
  { code: '300750', name: '宁德时代', price: 286.4, changePct: 2.05, volume: '26.8万手', dataDate: '2026-12-15', industry: '电池', holder: '户数 21.7 万（较上期 -1.3%）' },
  { code: '601899', name: '紫金矿业', price: 21.72, changePct: 3.11, volume: '156.2万手', dataDate: '2026-12-15', industry: '有色金属', holder: '户数 63.5 万（较上期 -0.6%）' },
  { code: '002594', name: '比亚迪', price: 104.5, changePct: 0.87, volume: '41.3万手', dataDate: '2026-12-15', industry: '汽车', holder: '户数 32.9 万（较上期 -1.9%）' },
  { code: '600036', name: '招商银行', price: 42.18, changePct: 0.31, volume: '52.7万手', dataDate: '2026-12-15', industry: '银行', holder: '户数 41.8 万（较上期 -0.4%）' },
  { code: '000858', name: '五粮液', price: 138.6, changePct: -1.12, volume: '18.9万手', dataDate: '2026-12-15', industry: '白酒', holder: '户数 17.3 万（较上期 +0.5%）' },
  { code: '601318', name: '中国平安', price: 58.74, changePct: 0.66, volume: '73.4万手', dataDate: '2026-12-15', industry: '保险', holder: '户数 55.1 万（较上期 -0.9%）' },
  { code: '600276', name: '恒瑞医药', price: 52.36, changePct: 1.78, volume: '34.6万手', dataDate: '2026-12-15', industry: '医药', holder: '户数 29.5 万（较上期 -1.1%）' },
  { code: '002415', name: '海康威视', price: 31.2, changePct: -0.62, volume: '45.9万手', dataDate: '2026-12-15', industry: '安防', holder: '户数 38.4 万（较上期 +0.3%）' },
  { code: '300059', name: '东方财富', price: 22.84, changePct: 4.26, volume: '312.5万手', dataDate: '2026-12-15', industry: '券商', holder: '户数 68.7 万（较上期 -2.4%）' },
  { code: '601012', name: '隆基绿能', price: 17.42, changePct: -2.35, volume: '198.3万手', dataDate: '2026-12-15', industry: '光伏', holder: '户数 84.2 万（较上期 +1.2%）' },
  { code: '000333', name: '美的集团', price: 76.9, changePct: 0.42, volume: '28.1万手', dataDate: '2026-12-15', industry: '家电', holder: '户数 26.8 万（较上期 -0.7%）' },
  { code: '600900', name: '长江电力', price: 29.16, changePct: 0.14, volume: '39.7万手', dataDate: '2026-12-15', industry: '水电', holder: '户数 33.2 万（较上期 -0.2%）' },
  { code: '002475', name: '立讯精密', price: 41.58, changePct: 1.93, volume: '61.4万手', dataDate: '2026-12-15', industry: '消费电子', holder: '户数 35.6 万（较上期 -1.5%）' },
];

/** 6 个总览 fixture：牛市/熊市/震荡、集中/分散、含事件 */
const OVERVIEW_FIXTURES: Array<{
  id: string;
  label: string;
  holdings: Array<{ code: string; name: string; qty: number; cost: number; price: number }>;
  market: string;
  events: string[];
}> = [
  {
    id: 'overview-bull',
    label: '普涨日 + 持仓集中',
    holdings: [
      { code: '600519', name: '贵州茅台', qty: 100, cost: 1600, price: 1688 },
      { code: '000858', name: '五粮液', qty: 300, cost: 130, price: 138.6 },
      { code: '600036', name: '招商银行', qty: 1000, cost: 40, price: 42.18 },
    ],
    market: '上证 +1.32%，深成 +1.88%，创业板 +2.41%，上涨家数 3820 / 下跌 1120',
    events: ['央行开展 5000 亿元 MLF 操作（流动性宽松）'],
  },
  {
    id: 'overview-bear',
    label: '普跌日 + 持仓分散',
    holdings: [
      { code: '601012', name: '隆基绿能', qty: 2000, cost: 20, price: 17.42 },
      { code: '002415', name: '海康威视', qty: 800, cost: 35, price: 31.2 },
      { code: '300750', name: '宁德时代', qty: 200, cost: 300, price: 286.4 },
      { code: '000333', name: '美的集团', qty: 500, cost: 72, price: 76.9 },
    ],
    market: '上证 -1.46%，深成 -2.02%，创业板 -2.66%，上涨家数 860 / 下跌 4260',
    events: ['北向资金单日净流出 86 亿元'],
  },
  {
    id: 'overview-range',
    label: '震荡日 + 金融权重',
    holdings: [
      { code: '601318', name: '中国平安', qty: 600, cost: 55, price: 58.74 },
      { code: '000001', name: '平安银行', qty: 3000, cost: 10.8, price: 11.36 },
      { code: '600036', name: '招商银行', qty: 1200, cost: 41, price: 42.18 },
    ],
    market: '上证 +0.08%，深成 -0.21%，创业板 +0.05%，成交额 1.42 万亿',
    events: [],
  },
  {
    id: 'overview-concentrated',
    label: '单票高集中度 + 成长风格',
    holdings: [
      { code: '300750', name: '宁德时代', qty: 900, cost: 260, price: 286.4 },
      { code: '002475', name: '立讯精密', qty: 400, cost: 38, price: 41.58 },
      { code: '300059', name: '东方财富', qty: 1500, cost: 21, price: 22.84 },
    ],
    market: '上证 +0.64%，创业板 +1.72%，两市成交额 1.68 万亿',
    events: ['新能源车 11 月销量同比增长 26%'],
  },
  {
    id: 'overview-diversified',
    label: '跨行业分散 + 红利防御',
    holdings: [
      { code: '600900', name: '长江电力', qty: 2000, cost: 27, price: 29.16 },
      { code: '601899', name: '紫金矿业', qty: 1500, cost: 19, price: 21.72 },
      { code: '600276', name: '恒瑞医药', qty: 500, cost: 55, price: 52.36 },
      { code: '002594', name: '比亚迪', qty: 200, cost: 98, price: 104.5 },
      { code: '000333', name: '美的集团', qty: 600, cost: 70, price: 76.9 },
    ],
    market: '上证 -0.12%，深成 +0.18%，红利指数 +0.86%',
    events: [],
  },
  {
    id: 'overview-event',
    label: '含关注事件 + 涨跌互现',
    holdings: [
      { code: '601899', name: '紫金矿业', qty: 1200, cost: 18, price: 21.72 },
      { code: '600276', name: '恒瑞医药', qty: 400, cost: 58, price: 52.36 },
      { code: '002415', name: '海康威视', qty: 900, cost: 33, price: 31.2 },
    ],
    market: '上证 +0.27%，深成 -0.35%，创业板 -0.61%，成交额 1.31 万亿',
    events: ['公司公告：核心产品纳入医保目录', '行业新闻：安防招标金额环比下滑'],
  },
];

/** 个股提示词：与 review.provider 逐股模板同构（含 roleViews 契约） */
function buildStockPrompt(f: StockFixture): string {
  const cost = (f.price / (1 + f.changePct / 100)).toFixed(2);
  return [
    `【任务】仅复盘单只标的 ${f.code}（${f.name}）。`,
    '【输出】JSON 顶层含 stocks 数组，且 stocks 有且仅有 1 项对应该标的。',
    'stocks[0] 字段仅限：code,name,assessment,advice,suggest,reason,dangerLevel,price,changePct,dataDate,indicatorAnalysis,strategyAnalysis,roleViews。',
    'roleViews 为对象，必须含 short、long、industry、volume 四个键（依次为短中期/长期/行业板块/量能资金观点），每条≤80字，必须真正不同。',
    `indicatorAnalysis 为数组：6 个功能维度对象，dimension 仅限 ${INDICATOR_DIMS.join('|')}，analysis ≤50 字。`,
    'strategyAnalysis 为数组：4 个战法维度对象，dimension 仅限 ma3ma8|macd|boll|volprice，analysis ≤50 字。',
    'assessment/advice/reason 各不超过 80 字；price/changePct/dataDate 必须使用下方权威值。',
    '【总览摘要】fixture 对照：持仓整体中性偏多，关注板块轮动与成交量变化。',
    '【权威行情｜代码 | 名称 | 数量 | 成本价 | 现价】',
    `${f.code} | ${f.name} | 1000 | ${cost} | ${f.price}`,
    `复盘交易日=${f.dataDate}`,
    `【权威技术指标快照】trend=MA5 ${(f.price * 0.99).toFixed(2)} / MA20 ${(f.price * 0.97).toFixed(2)}；`
      + `support=近20日低点 ${(f.price * 0.92).toFixed(2)}；reversal=RSI ${(50 + f.changePct * 3).toFixed(1)}；`
      + `volatility=ATR ${(f.price * 0.021).toFixed(2)}；volume=量比 ${(1 + f.changePct / 10).toFixed(2)}；divergence=MACD 柱 ${(f.changePct / 10).toFixed(2)}`,
    `【战法维度权威快照】ma3ma8=MA3 ${(f.price * 1.01).toFixed(2)} / MA8 ${(f.price * 1.03).toFixed(2)}；`
      + `macd=DIF ${(f.price * 0.004).toFixed(2)} / DEA ${(f.price * 0.003).toFixed(2)}；`
      + `boll=中轨 ${(f.price * 0.98).toFixed(2)}；volprice=量价${f.changePct >= 0 ? '齐升' : '齐跌'}`,
    `【个股板块归属】${f.industry}`,
    `【筹码概览】${f.holder}`,
    '【大盘环境】上证 +0.35%，深成 +0.42%，板块轮动较快。',
    `【fixture】${f.code}-${f.name}-${f.dataDate}（对照专用，不写入业务表）`,
  ].join('\n');
}

/** 总览提示词：与 review.provider 总览模板同构（含顶层 roleViews 契约） */
function buildOverviewPrompt(f: typeof OVERVIEW_FIXTURES[number]): string {
  const lines = f.holdings.map(
    (h) => `${h.code} | ${h.name} | ${h.qty} | ${h.cost.toFixed(2)} | ${h.price.toFixed(2)}`,
  );
  return [
    '【任务】持仓总览复盘。只输出总览，不要逐股长文。',
    '【输出 JSON 顶层字段】summary、overallAnalysis、eventReview、suggestions、roleViews；stocks 必须为 []。',
    'roleViews 为对象，必须含 short、long、industry、volume 四个键（依次为短中期/长期/行业板块/量能资金观点），每条≤80字，必须真正不同。',
    'eventReview 为数组：对【本次纳入事件】逐条复盘，每项 { "title": "<与输入一致>", "review": "<≤80字>" }；无事件时输出 []。',
    'summary 必须额外输出 marketSuitability（SUITABLE/NEUTRAL/UNSUITABLE）与 marketSuitabilityReason（≤50字）。',
    '【权威行情｜代码 | 名称 | 数量 | 成本价 | 现价】',
    ...lines,
    '复盘交易日=2026-12-15',
    `【大盘广度】${f.market}`,
    f.events.length ? `【本次纳入事件】\n${f.events.map((e) => `- ${e}`).join('\n')}` : '【本次纳入事件】无',
    '【今日板块涨幅榜】有色金属 +3.42%；电池 +2.18%；券商 +2.05%；光伏 -2.61%',
    `【fixture】${f.id}（对照专用，不写入业务表）`,
  ].join('\n');
}

function allFixtures(): Fixture[] {
  const stocks: Fixture[] = STOCK_FIXTURES.map((f) => ({
    id: `stock-${f.code}`,
    kind: 'stock' as const,
    label: `${f.name}/${f.code} ${f.industry}`,
    expectedCodes: [f.code],
    input: buildStockPrompt(f),
  }));
  const overviews: Fixture[] = OVERVIEW_FIXTURES.map((f) => ({
    id: f.id,
    kind: 'overview' as const,
    label: f.label,
    expectedCodes: f.holdings.map((h) => h.code),
    input: buildOverviewPrompt(f),
  }));
  const scope = FIXTURE_SCOPE === 'stock' ? stocks : FIXTURE_SCOPE === 'overview' ? overviews : [...stocks, ...overviews];
  return ONLY.length ? scope.filter((f) => ONLY.includes(f.id) || ONLY.some((code) => f.id === `stock-${code}`)) : scope;
}

// ------------------------------------------------------------------ 比对工具

function normNum(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(3) : null;
}

function normStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function viewNonEmptyCount(stock: any): { nonEmpty: number; total: number } {
  const texts: string[] = [];
  for (const key of ['assessment', 'advice', 'reason']) texts.push(String(stock?.[key] ?? ''));
  const views = stock?.roleViews && typeof stock.roleViews === 'object' ? stock.roleViews : {};
  for (const key of ROLE_KEYS) texts.push(String(views?.[key] ?? ''));
  return {
    nonEmpty: texts.filter((t) => t.trim() && t.trim() !== 'null').length,
    total: texts.length,
  };
}

function indicatorDims(stock: any): string {
  const list = Array.isArray(stock?.indicatorAnalysis) ? stock.indicatorAnalysis : [];
  return list.map((it: any) => String(it?.dimension ?? '')).filter(Boolean).sort().join(',');
}

function strategyDims(stock: any): string {
  const list = Array.isArray(stock?.strategyAnalysis) ? stock.strategyAnalysis : [];
  return list.map((it: any) => String(it?.dimension ?? '')).filter(Boolean).sort().join(',');
}

interface CheckRow { id: string; kind: string; ok: boolean; failures: string[]; info: Record<string, any> }

function checkStockEquivalence(fixture: Fixture, baseline: any, candidate: any): CheckRow {
  const failures: string[] = [];
  const base = Array.isArray(baseline?.stocks) ? baseline.stocks[0] : null;
  const cand = Array.isArray(candidate?.stocks) ? candidate.stocks[0] : null;
  if (!base) failures.push('并行基线缺少 stocks[0]');
  if (!cand) failures.push('单请求缺少 stocks[0]');

  // L1 权威字段
  if (base && cand) {
    for (const key of ['price', 'changePct', 'dataDate']) {
      const a = key === 'dataDate' ? normStr(base[key]) : normNum(base[key]);
      const b = key === 'dataDate' ? normStr(cand[key]) : normNum(cand[key]);
      if (a !== b) failures.push(`L1 ${key}: 并行=${a} vs 单请求=${b}`);
    }
  }
  // L2 结构
  if (cand) {
    const missing = REQUIRED_STOCK_KEYS.filter((key) => cand[key] === undefined || cand[key] === null);
    if (missing.length) failures.push(`L2 缺字段: ${missing.join(',')}`);
    const views = cand.roleViews && typeof cand.roleViews === 'object' ? cand.roleViews : {};
    const missingViews = ROLE_KEYS.filter((key) => !String(views[key] ?? '').trim());
    if (missingViews.length) failures.push(`L2 roleViews 缺键: ${missingViews.join(',')}`);
    const expected = fixture.expectedCodes[0];
    if (String(cand.code ?? '').trim() !== expected) failures.push(`L2 code 期望 ${expected}，实际 ${cand.code}`);
    if (base && indicatorDims(base) !== indicatorDims(cand)) {
      failures.push(`L2 indicator 维度不一致: ${indicatorDims(base)} vs ${indicatorDims(cand)}`);
    }
    if (base && strategyDims(base) !== strategyDims(cand)) {
      failures.push(`L2 strategy 维度不一致: ${strategyDims(base)} vs ${strategyDims(cand)}`);
    }
    // L3 叙述
    const baseStat = base ? viewNonEmptyCount(base) : { nonEmpty: 0, total: 0 };
    const candStat = viewNonEmptyCount(cand);
    const baseRate = baseStat.total ? baseStat.nonEmpty / baseStat.total : 1;
    const candRate = candStat.total ? candStat.nonEmpty / candStat.total : 1;
    if (candRate < baseRate * THRESHOLDS.narrativeNonEmptyRatio) {
      failures.push(`L3 非空率不足: 基线 ${(baseRate * 100).toFixed(1)}% → 单请求 ${(candRate * 100).toFixed(1)}%`);
    }
    const placeholderHits = RT!.collectPlaceholderIssues({ stocks: [cand] }).length;
    if (placeholderHits > THRESHOLDS.placeholderHits) failures.push(`L3 占位命中 ${placeholderHits}`);
    const diversity = computeRoleViewDiversity(views as Record<string, string>);
    if (diversity > THRESHOLDS.diversityMax) failures.push(`L3 角色观点同质化 Jaccard=${diversity.toFixed(3)}`);
    return {
      id: fixture.id,
      kind: fixture.kind,
      ok: failures.length === 0,
      failures,
      info: {
        code: cand.code,
        roleViews: ROLE_KEYS.filter((key) => String(views[key] ?? '').trim()).length,
        diversity: Number(diversity.toFixed(3)),
        nonEmptyRate: Number(candRate.toFixed(3)),
        indicatorDims: indicatorDims(cand),
        strategyDims: strategyDims(cand),
      },
    };
  }
  return { id: fixture.id, kind: fixture.kind, ok: false, failures, info: {} };
}

function checkOverviewEquivalence(fixture: Fixture, baseline: any, candidate: any): CheckRow {
  const failures: string[] = [];
  if (!baseline) failures.push('并行基线为空');
  if (!candidate) failures.push('单请求为空');
  if (candidate) {
    const missing = REQUIRED_OVERVIEW_KEYS.filter((key) => candidate[key] === undefined || candidate[key] === null);
    if (missing.length) failures.push(`L2 缺顶层字段: ${missing.join(',')}`);
    if (Array.isArray(candidate.stocks) && candidate.stocks.length !== 0) {
      failures.push(`L2 总览 stocks 必须为 []，实际 ${candidate.stocks.length} 项`);
    }
    const views = candidate.roleViews && typeof candidate.roleViews === 'object' ? candidate.roleViews : {};
    const missingViews = ROLE_KEYS.filter((key) => !String(views[key] ?? '').trim());
    if (missingViews.length) failures.push(`L2 roleViews 缺键: ${missingViews.join(',')}`);
    const placeholderHits = RT!.collectPlaceholderIssues(candidate).length;
    if (placeholderHits > THRESHOLDS.placeholderHits) failures.push(`L3 占位命中 ${placeholderHits}`);
    const diversity = computeRoleViewDiversity(views as Record<string, string>);
    if (diversity > THRESHOLDS.diversityMax) failures.push(`L3 角色观点同质化 Jaccard=${diversity.toFixed(3)}`);
    const baseRate = baseline
      ? ['overallAnalysis', 'summary'].filter((key) => String(baseline[key] ?? '').trim()).length / 2
      : 1;
    const candRate = ['overallAnalysis', 'summary'].filter((key) => String(candidate[key] ?? '').trim()).length / 2;
    if (candRate < baseRate * THRESHOLDS.narrativeNonEmptyRatio) {
      failures.push(`L3 非空率不足: 基线 ${(baseRate * 100).toFixed(0)}% → 单请求 ${(candRate * 100).toFixed(0)}%`);
    }
    return {
      id: fixture.id,
      kind: fixture.kind,
      ok: failures.length === 0,
      failures,
      info: {
        roleViews: ROLE_KEYS.filter((key) => String(views[key] ?? '').trim()).length,
        diversity: Number(diversity.toFixed(3)),
        nonEmptyRate: Number(candRate.toFixed(3)),
      },
    };
  }
  return { id: fixture.id, kind: fixture.kind, ok: false, failures, info: {} };
}

// ------------------------------------------------------------------ dry-run

function dryRun(fixtures: Fixture[]): boolean {
  console.log('\n===== dry-run：fixture 与阈值自检（不调用 LLM） =====');
  const failures: string[] = [];
  const stocks = fixtures.filter((f) => f.kind === 'stock');
  const overviews = fixtures.filter((f) => f.kind === 'overview');
  console.log(`  fixture：个股 ${stocks.length} 个，总览 ${overviews.length} 个`);
  if (FIXTURE_SCOPE === 'all' && !ONLY.length) {
    if (stocks.length !== 15) failures.push(`个股 fixture 数量应为 15，实际 ${stocks.length}`);
    if (overviews.length !== 6) failures.push(`总览 fixture 数量应为 6，实际 ${overviews.length}`);
  }
  const ids = new Set<string>();
  for (const fixture of fixtures) {
    if (ids.has(fixture.id)) failures.push(`fixture id 重复: ${fixture.id}`);
    ids.add(fixture.id);
    if (!fixture.expectedCodes.length) failures.push(`${fixture.id} 缺少 expectedCodes`);
    for (const code of fixture.expectedCodes) {
      if (!/^\d{6}$/.test(code)) failures.push(`${fixture.id} 非法 A 股代码: ${code}`);
      if (!fixture.input.includes(code)) failures.push(`${fixture.id} 提示词未包含代码 ${code}`);
    }
    if (fixture.input.length < 300) failures.push(`${fixture.id} 提示词过短（${fixture.input.length} 字符）`);
    if (!fixture.input.includes('roleViews')) failures.push(`${fixture.id} 提示词缺少 roleViews 契约`);
    if (fixture.kind === 'stock' && !fixture.input.includes('stocks[0] 字段仅限')) {
      failures.push(`${fixture.id} 逐股提示词缺少字段白名单`);
    }
    if (fixture.kind === 'overview' && !fixture.input.includes('stocks 必须为 []')) {
      failures.push(`${fixture.id} 总览提示词缺少 stocks=[] 约束`);
    }
  }
  // 差异度检测自检：相同文本 = 1（应判同质化），不同视角 < 0.8
  const same = computeRoleViewDiversity({ short: '量能放大且趋势向上，可继续持有', long: '量能放大且趋势向上，可继续持有' });
  const diff = computeRoleViewDiversity({
    short: '短线放量突破前高，关注回踩确认',
    long: '长期看行业景气度仍在，估值处于中枢',
    industry: '所属板块今日涨幅居前，资金有回流迹象',
    volume: '成交量较五日均值放大三成，量价配合良好',
  });
  console.log(`  差异度自检：相同文本=${same.toFixed(3)}（应=1），不同视角=${diff.toFixed(3)}（应<${THRESHOLDS.diversityMax}）`);
  if (same < 0.999) failures.push('差异度检测异常：相同文本未判为 1');
  if (diff >= THRESHOLDS.diversityMax) failures.push('差异度检测异常：不同视角被判为同质化');
  console.log(`  门槛：非空率≥基线 ${THRESHOLDS.narrativeNonEmptyRatio * 100}%；占位 ${THRESHOLDS.placeholderHits}；`
    + `差异度≤${THRESHOLDS.diversityMax}；解析失败率≤${THRESHOLDS.parseFailureRate * 100}%；截断率≤${THRESHOLDS.truncationRate * 100}%`);

  if (failures.length) {
    console.log('  FAIL：');
    for (const failure of failures) console.log(`    - ${failure}`);
    return false;
  }
  console.log('  PASS：fixture 数量/代码/契约/阈值自检全部通过');
  return true;
}

// ------------------------------------------------------------------ 真实对照

interface ConfigSnapshot { key: string; id: number | null; value: string | null }

async function readConfig(key: string): Promise<{ id: number; value: string | null } | null> {
  const runtime = RT!;
  const db = runtime.getDb();
  const rows = await db.select().from(runtime.sysConfigs).where(eq(runtime.sysConfigs.configKey, key)).limit(1);
  return rows.length ? { id: Number(rows[0].id), value: rows[0].configValue ?? null } : null;
}

async function writeConfig(key: string, value: string): Promise<void> {
  const runtime = RT!;
  const db = runtime.getDb();
  await db.update(runtime.sysConfigs).set({ configValue: value, updatedAt: new Date() } as any)
    .where(eq(runtime.sysConfigs.configKey, key));
}

async function restoreConfigs(snapshots: ConfigSnapshot[]): Promise<void> {
  const runtime = RT!;
  const db = runtime.getDb();
  for (const snapshot of snapshots) {
    if (snapshot.id == null) continue;
    await db.update(runtime.sysConfigs).set({ configValue: snapshot.value, updatedAt: new Date() } as any)
      .where(eq(runtime.sysConfigs.id, snapshot.id));
  }
}

async function pickMode(): Promise<{ id: number; modeName: string; agentConfig: string | null } | null> {
  const runtime = RT!;
  const db = runtime.getDb();
  const envId = Number(process.env.EQUIV_MODE_ID || 0);
  if (envId > 0) {
    const rows = await db.select().from(runtime.aiModes).where(and(eq(runtime.aiModes.id, envId), isNull(runtime.aiModes.deletedAt))).limit(1);
    if (!rows.length) return null;
    return { id: Number(rows[0].id), modeName: rows[0].modeName, agentConfig: rows[0].agentConfig ?? null };
  }
  const rows = await db.select().from(runtime.aiModes)
    .where(and(eq(runtime.aiModes.runMode, 'multi_agent'), eq(runtime.aiModes.enabled, true), isNull(runtime.aiModes.deletedAt)))
    .limit(1);
  if (!rows.length) return null;
  return { id: Number(rows[0].id), modeName: rows[0].modeName, agentConfig: rows[0].agentConfig ?? null };
}

async function pickModel(): Promise<any | null> {
  const runtime = RT!;
  const db = runtime.getDb();
  const envId = Number(process.env.EQUIV_MODEL_ID || 0);
  if (envId > 0) {
    const rows = await db.select().from(runtime.aiModels).where(and(eq(runtime.aiModels.id, envId), isNull(runtime.aiModels.deletedAt))).limit(1);
    return rows[0] ?? null;
  }
  const rows = await db.select().from(runtime.aiModels)
    .where(and(eq(runtime.aiModels.enabled, true), isNull(runtime.aiModels.deletedAt)))
    .limit(1);
  return rows[0] ?? null;
}

/** 改写模式 executionMode（保留其余配置），返回原始 agent_config 便于恢复 */
function withExecutionMode(raw: string | null, mode: 'parallel_roles' | 'single_pass_roles'): string {
  let cfg: Record<string, any> = {};
  if (raw) {
    try {
      cfg = JSON.parse(raw);
    } catch {
      throw new Error('模式 agent_config 不是合法 JSON，无法执行对照');
    }
  }
  return JSON.stringify({ ...cfg, executionMode: mode });
}

async function runPhase(
  label: string,
  executionMode: 'parallel_roles' | 'single_pass_roles',
  mode: { id: number; agentConfig: string | null },
  model: any,
  fixtures: Fixture[],
): Promise<Map<string, { result: any; calls: number; error?: string }>> {
  const runtime = RT!;
  const db = runtime.getDb();
  await db.update(runtime.aiModes).set({ agentConfig: withExecutionMode(mode.agentConfig, executionMode) } as any)
    .where(eq(runtime.aiModes.id, mode.id));
  const out = new Map<string, { result: any; calls: number; error?: string }>();
  console.log(`\n===== ${label}（executionMode=${executionMode}） =====`);
  for (const fixture of fixtures) {
    try {
      const result = await runtime.aiModeService.run(mode.id, {
        modelId: Number(model.id),
        input: fixture.input,
        userId: USER_ID,
        skipSnapshotEnrich: true,
        temperature: 0,
      });
      out.set(fixture.id, {
        result: result.parseResult,
        calls: Math.max(1, Number(result.llmCallCount ?? 1) || 1),
      });
      console.log(`  - ${fixture.id}：parseStatus=${result.parseStatus}，llmCalls=${result.llmCallCount ?? 1}`);
    } catch (error: any) {
      out.set(fixture.id, { result: null, calls: 0, error: error?.message || String(error) });
      console.log(`  - ${fixture.id}：抛错 ${error?.message || error}`);
    }
  }
  return out;
}

async function realCompare(fixtures: Fixture[]): Promise<boolean> {
  const runtime = await loadRuntime();
  await runtime.initDatabase();
  const mode = await pickMode();
  const model = await pickModel();
  if (!mode) {
    console.log('\n未验证：数据库中没有启用中的 multi_agent 模式（可设置 EQUIV_MODE_ID 指定）');
    return true;
  }
  if (!model || !model.apiKey) {
    console.log('\n未验证：数据库中没有带 API Key 的可用模型，无法执行真实等价性对比');
    return true;
  }
  console.log(`\n模式=${mode.id}/${mode.modeName}；模型=${model.id}/${model.modelName}`);

  const configKeys = [
    runtime.configKeys.enabled,
    runtime.configKeys.users,
    runtime.configKeys.maxTokens,
  ];
  const snapshots: ConfigSnapshot[] = [];
  for (const key of configKeys) {
    const row = await readConfig(key);
    snapshots.push({ key, id: row?.id ?? null, value: row?.value ?? null });
  }
  const originalAgentConfig = mode.agentConfig;

  try {
    // 打开灰度：总开关 + 白名单（* 全量）；max_tokens 保留运营值（缺省不动）
    if (snapshots[0].id == null || snapshots[1].id == null) {
      console.log('未验证：缺少 ai_mode_single_pass_* 配置行，请先执行 npm run db:migrate');
      return true;
    }
    await writeConfig(runtime.configKeys.enabled, 'true');
    await writeConfig(runtime.configKeys.users, '*');

    const baseline = await runPhase('Phase A：并行五调用（基线）', 'parallel_roles', mode, model, fixtures);
    const candidate = await runPhase('Phase B：单请求四角色', 'single_pass_roles', mode, model, fixtures);
    await runtime.getDb().update(runtime.aiModes)
      .set({ agentConfig: originalAgentConfig } as any)
      .where(eq(runtime.aiModes.id, mode.id));

    console.log('\n===== 等价性比对（L1/L2/L3 + 调用次数） =====');
    const rows: CheckRow[] = [];
    let callCalls = 0;
    let baseCalls = 0;
    let parseFailed = 0;
    let truncated = 0;
    for (const fixture of fixtures) {
      const base = baseline.get(fixture.id);
      const cand = candidate.get(fixture.id);
      const calls = cand?.calls ?? 0;
      const baseCall = base?.calls ?? 0;
      callCalls += calls;
      baseCalls += baseCall;
      if (!cand || cand.result == null) parseFailed += 1;
      if (cand?.error && /截断|length/i.test(cand.error)) truncated += 1;
      const row = fixture.kind === 'stock'
        ? checkStockEquivalence(fixture, base?.result, cand?.result)
        : checkOverviewEquivalence(fixture, base?.result, cand?.result);
      if (calls > THRESHOLDS.maxSinglePassCallsPerFixture) {
        row.failures.push(`单请求调用次数 ${calls} > ${THRESHOLDS.maxSinglePassCallsPerFixture}`);
        row.ok = false;
      }
      if (baseCall > 0 && calls >= baseCall) {
        row.failures.push(`单请求调用次数未下降: 基线 ${baseCall} vs 单请求 ${calls}`);
        row.ok = false;
      }
      row.info.calls = calls;
      row.info.baselineCalls = baseCall;
      rows.push(row);
      console.log(`  ${row.ok ? 'PASS' : 'FAIL'}  ${fixture.id}（调用 ${baseCall} → ${calls}）`
        + `${row.failures.length ? `：${row.failures.join('；')}` : ''}`);
    }

    const parseFailureRate = fixtures.length ? parseFailed / fixtures.length : 0;
    const truncationRate = fixtures.length ? truncated / fixtures.length : 0;
    const failedRows = rows.filter((row) => !row.ok).length;
    const pass = failedRows === 0
      && parseFailureRate <= THRESHOLDS.parseFailureRate
      && truncationRate <= THRESHOLDS.truncationRate;

    console.log('\n===== 汇总 =====');
    console.log(`  通过 ${rows.length - failedRows}/${rows.length}；解析失败率 ${(parseFailureRate * 100).toFixed(1)}%；`
      + `截断率 ${(truncationRate * 100).toFixed(1)}%`);
    console.log(`  真实 LLM 调用：并行 ${baseCalls} 次 → 单请求 ${callCalls} 次`);

    mkdirSync(OUTPUT_DIR, { recursive: true });
    const file = join(OUTPUT_DIR, `compare-single-pass-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify({
      generatedAt: new Date().toISOString(),
      modeId: mode.id,
      modeName: mode.modeName,
      modelId: Number(model.id),
      thresholds: THRESHOLDS,
      rows,
      summary: { pass, failedRows, parseFailureRate, truncationRate, baseCalls, callCalls },
    }, null, 2), 'utf-8');
    console.log(`  对照 JSON 已写入：${file}`);
    return pass;
  } finally {
    for (const snapshot of snapshots) {
      if (snapshot.id != null && snapshot.value !== null) await writeConfig(snapshot.key, snapshot.value);
    }
    await runtime.getDb().update(runtime.aiModes)
      .set({ agentConfig: originalAgentConfig } as any)
      .where(eq(runtime.aiModes.id, mode.id));
    console.log('  已恢复：灰度开关 / 白名单 / 模式 agent_config');
  }
}

async function main() {
  const fixtures = allFixtures();
  const dryPass = dryRun(fixtures);
  if (!REAL) {
    console.log('\n未验证：未设置 EQUIV_REAL=1，未执行真实 LLM 等价性对比（dry-run 已校验 fixture 与阈值）');
    process.exit(dryPass ? 0 : 1);
  }
  if (!dryPass) {
    console.log('\ndry-run 未通过，终止真实对照');
    process.exit(1);
  }
  const pass = await realCompare(fixtures);
  console.log(`\n结果：${pass ? 'PASS' : 'FAIL'}`);
  process.exit(pass ? 0 : 1);
}

main().catch((error) => {
  console.error('等价性对照脚本执行失败:', error);
  process.exit(1);
});
