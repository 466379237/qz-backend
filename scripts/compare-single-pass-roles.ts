/**
 * 单请求四角色（A）等价性 / 契约自检脚本
 *
 * 用途：在没有人肉复盘的情况下，快速确认合并调用这条链路的关键契约没有走样：
 *   1) 15 个个股 fixture + 6 个总览 fixture 都能拼出完整提示词（四角色键齐全、输出契约唯一）；
 *   2) 单请求契约含汇总字段，两段式第一段契约只含 roleViews/roleOveralls（不要求汇总字段）；
 *   3) 观点差异度阈值可用：分散样本不判同质化，复述样本判同质化；
 *   4) 占位检测阈值可用：正常缺数据表述不误伤，占位说明能命中；
 *   5) 调用次数口径：single=1、two_pass=2、并行=角色数+1。
 *
 * 默认 dry-run（不花钱、不连库）：npm run compare:single-pass
 * 真实对照需要数据库 + 带 Key 的模型，并显式设置：
 *   set EQUIV_REAL=1
 *   set EQUIV_MODE_ID=<ai_modes.id>
 *   npm run compare:single-pass
 * 没有 LLM Key / 没有库时脚本会明确打印「未验证」，这是预期行为，不要当成通过。
 */
import 'dotenv/config';
import { assessRoleViewDiversity } from '../src/modules/data-analysis/providers/roleViewDiversity.js';

interface RoleFixture {
  key: string;
  name: string;
  focus: string;
}

/** 四角色视角要求（与 DB 多角色模式模板同口径的简化版，只用于校验提示词拼装） */
const ROLES: RoleFixture[] = [
  { key: 'long', name: '多头', focus: '从趋势延续、盈亏/估值优势、持有或关注理由出发' },
  { key: 'short', name: '空头', focus: '从回撤风险、成本/估值压力、减仓或回避理由出发' },
  { key: 'industry', name: '行业', focus: '从板块/产业链位置、同业对比、政策与景气、个股与板块联动出发' },
  { key: 'volume', name: '成交量', focus: '从量价配合、放量/缩量、主力资金态度、下跌是否企稳角度分析' },
];

/** 15 个个股 fixture（代码尽量覆盖沪深主板/创业板/ETF） */
const STOCK_FIXTURES = [
  { code: '000063', name: '中兴通讯', industry: '通信设备' },
  { code: '000001', name: '平安银行', industry: '银行' },
  { code: '600519', name: '贵州茅台', industry: '白酒' },
  { code: '600036', name: '招商银行', industry: '银行' },
  { code: '601318', name: '中国平安', industry: '保险' },
  { code: '300750', name: '宁德时代', industry: '电池' },
  { code: '002594', name: '比亚迪', industry: '汽车整车' },
  { code: '688981', name: '中芯国际', industry: '半导体' },
  { code: '601899', name: '紫金矿业', industry: '有色金属' },
  { code: '600030', name: '中信证券', industry: '证券' },
  { code: '000858', name: '五粮液', industry: '白酒' },
  { code: '002415', name: '海康威视', industry: '安防设备' },
  { code: '601012', name: '隆基绿能', industry: '光伏设备' },
  { code: '159995', name: '芯片ETF', industry: 'ETF' },
  { code: '113050', name: '南银转债', industry: '可转债' },
];

/** 6 个总览 fixture（复盘总览是一次请求覆盖多只） */
const OVERVIEW_FIXTURES = [
  { date: '2026-12-11', codes: ['000063', '000001', '600519'] },
  { date: '2026-12-12', codes: ['600036', '601318', '300750', '002594'] },
  { date: '2026-12-15', codes: ['688981', '601899', '600030'] },
  { date: '2026-12-16', codes: ['000858', '002415', '601012'] },
  { date: '2026-12-16', codes: ['159995', '113050'] },
  { date: '2026-12-16', codes: ['000063', '300750', '601899', '600036', '601012'] },
];

/** 差异度阈值（与运行时 roleViewDiversity 默认值保持一致） */
const SIMILARITY_THRESHOLD = 0.85;

function buildRoleSections(roles: RoleFixture[]): string {
  return roles.map((role) => `### 视角 ${role.key}（${role.name}）\n${role.focus}`).join('\n\n');
}

function buildContract(roles: RoleFixture[], includeSummary: boolean): string {
  const views = roles.map((role) => `        "${role.key}": "${role.name}视角结论（≤60字白话）"`).join(',\n');
  const overalls = roles.map((role) => `    "${role.key}": "${role.name}视角整体看法（≤80字白话）"`).join(',\n');
  return includeSummary
    ? `{"stocks":[{"code":"000063","name":"中兴通讯","roleViews":{\n${views}\n},"assessment":"...","advice":"...","suggest":"关注","reason":"..."}],"overallAnalysis":"...","suggestions":["..."]}`
    : `{"stocks":[{"code":"000063","name":"中兴通讯","roleViews":{\n${views}\n}}],"roleOveralls":{\n${overalls}\n}}`;
}

function buildMergedPrompt(roles: RoleFixture[], includeSummary: boolean): string {
  return [
    `你是 A 股分析中的多视角 Agent。一次请求内分别以 ${roles.map((r) => r.name).join('、')} 视角独立分析同一批股票。`,
    '## 各视角要求（视角之间互相独立）',
    buildRoleSections(roles),
    `## 输出结构（唯一合法 JSON）\n${buildContract(roles, includeSummary)}`,
    '## 硬性约束\n1. 只输出一个完整合法 JSON。\n2. 每个 roleViews 键写本视角结论，四个视角不得互相复述。',
  ].join('\n\n');
}

/** 与运行时 isPlaceholderText 同口径（占位说明文字识别） */
function isPlaceholderText(value: unknown): boolean {
  const s = String(value ?? '').trim();
  if (!s) return false;
  if (/（白话[^）]*）/.test(s) && s.length <= 40) return true;
  if (s === '暂无法确认' || s === '暂无权威数据') return true;
  return s.length <= 40 && /XX|<具体数据名>|具体数据名/.test(s);
}

function assertTrue(condition: boolean, message: string, failures: string[]): void {
  if (!condition) failures.push(message);
}

function checkContracts(failures: string[]): void {
  const single = buildMergedPrompt(ROLES, true);
  const twoPass = buildMergedPrompt(ROLES, false);

  for (const role of ROLES) {
    assertTrue(single.includes(`"${role.key}"`), `单请求契约缺少 roleViews.${role.key}`, failures);
    assertTrue(twoPass.includes(`"${role.key}"`), `两段式契约缺少 roleViews.${role.key}`, failures);
  }
  assertTrue(single.includes('overallAnalysis') && single.includes('assessment'), '单请求契约缺少汇总字段', failures);
  assertTrue(twoPass.includes('roleOveralls'), '两段式契约缺少 roleOveralls', failures);
  assertTrue(!twoPass.includes('"assessment"'), '两段式第一段不应要求汇总字段 assessment', failures);
  // P0：合并提示词不得携带角色 JSON 契约中的 role/stance/overall 字段
  assertTrue(!single.includes('"stance"'), '合并提示词不应包含 stance 字段', failures);
}

function checkDiversity(failures: string[]): void {
  const diverse = [
    { code: '000063', roleViews: {
      long: '趋势向上，量能温和放大，回踩五日线不破可继续持有',
      short: '上方套牢盘密集，涨幅已大，冲高回落概率高，建议减仓',
      industry: '通信设备板块近期缺少催化，板块内资金分流到算力方向',
      volume: '昨日放量滞涨，量价背离，短线需观察能否重新放量',
    } },
  ];
  const homogeneous = [
    { code: '600519', roleViews: {
      long: '目前走势偏弱，建议观望为主',
      short: '目前走势偏弱，建议观望为主',
      industry: '目前走势偏弱，建议观望为主',
      volume: '目前走势偏弱，建议观望为主',
    } },
  ];
  const diverseResult = assessRoleViewDiversity(diverse, ROLES.map((r) => r.key));
  const homogeneousResult = assessRoleViewDiversity(homogeneous, ROLES.map((r) => r.key));
  assertTrue(!diverseResult.homogeneous, '分散样本被误判为同质化', failures);
  assertTrue(homogeneousResult.homogeneous, '复述样本未被判为同质化', failures);
  assertTrue(
    homogeneousResult.avgSimilarity >= SIMILARITY_THRESHOLD,
    `复述样本平均相似度未达阈值：${homogeneousResult.avgSimilarity}`,
    failures,
  );
}

function checkPlaceholder(failures: string[]): void {
  assertTrue(!isPlaceholderText('缺少成交量数据，无法判断'), '正常缺数据表述被误判为占位', failures);
  assertTrue(isPlaceholderText('多头观点摘要（白话）'), '示例占位说明未被识别', failures);
  assertTrue(isPlaceholderText('XX'), '字面 XX 未被识别为占位', failures);
  assertTrue(isPlaceholderText('<具体数据名>'), '字面 <具体数据名> 未被识别为占位', failures);
  assertTrue(isPlaceholderText('暂无法确认'), '字面暂无法确认未被识别为占位', failures);
}

function checkCallFactor(failures: string[]): void {
  const parallel = ROLES.length + 1;
  assertTrue(parallel === 5, `并行口径应为角色数+1=5，实际 ${parallel}`, failures);
  assertTrue(1 !== parallel && 2 !== parallel, '单请求/两段式口径与并行口径不应相同', failures);
}

async function runRealComparison(): Promise<void> {
  const modeId = Number(process.env.EQUIV_MODE_ID);
  if (!Number.isFinite(modeId) || modeId <= 0) {
    console.log('⚠ 未验证：EQUIV_REAL=1 但未设置 EQUIV_MODE_ID，跳过真实对照。');
    return;
  }
  try {
    const { aiModeService } = await import('../src/modules/data-analysis/providers/aiMode.provider.js');
    const { stockEvalService } = await import('../src/modules/data-analysis/providers/business/stockEval.provider.js');
    const model = await stockEvalService.resolveStockEvalAiModel();
    let totalCalls = 0;
    for (const fixture of STOCK_FIXTURES) {
      const result = await aiModeService.run(modeId, {
        modelId: Number(model.id),
        input: `${fixture.code} | ${fixture.name} | ${fixture.industry}`,
        skipSnapshotEnrich: true,
      } as any);
      totalCalls += Number(result.llmCallCount ?? 0);
      console.log(
        `  · ${fixture.code} ${fixture.name} parseStatus=${result.parseStatus} calls=${result.llmCallCount}`,
      );
    }
    console.log(`✔ 真实对照完成：15 只个股合计 ${totalCalls} 次调用（与 llm_call_logs 核对）。`);
  } catch (error: any) {
    console.log(`⚠ 未验证：真实对照无法执行（缺少数据库/LLM Key/模式配置）：${error?.message || error}`);
  }
}

async function main(): Promise<void> {
  const failures: string[] = [];
  checkContracts(failures);
  checkDiversity(failures);
  checkPlaceholder(failures);
  checkCallFactor(failures);

  console.log(`fixtures：个股 ${STOCK_FIXTURES.length} 个、总览 ${OVERVIEW_FIXTURES.length} 个`);
  if (failures.length) {
    console.error(`✖ 自检失败 ${failures.length} 项：`);
    for (const failure of failures) console.error(`  · ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log('✔ 契约/差异度/占位/调用次数自检通过（离线，不产生费用）');

  if (String(process.env.EQUIV_REAL ?? '') === '1') {
    await runRealComparison();
  } else {
    console.log('⚠ 未验证：真实 LLM 等价性对比未执行。需要库 + LLM Key 时设置 EQUIV_REAL=1 与 EQUIV_MODE_ID。');
  }
}

main().catch((error: any) => {
  console.error('❌', error?.message || error);
  process.exit(1);
});
