import 'dotenv/config';
import {
  convergeSingleStockBundle,
  isSingleStockKeyword,
} from '../src/modules/data-analysis/providers/business/stockEvalAuthority.js';
import { stockEvalService } from '../src/modules/data-analysis/providers/business/stockEval.provider.js';

/**
 * 单股输入 bundle.stocks 确定性收敛 · 零成本验证
 *
 * 目的：证明「同一输入重复 N 次 → stocksLen 恒定」，且收敛不改写任何 L1 权威字段。
 * 全程只跑纯函数 + legacy 取包络方法，不连库、不调 LLM（零成本、可进 CI）。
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

/** 构造模型偶发多股返回（与 B6 实测的 7 只/8 只形态一致） */
function multiStockPayload(code: string, name: string, extraCount: number) {
  const stocks: Record<string, any>[] = [];
  for (let i = 0; i < extraCount; i++) {
    // 伪条目用「code==name」形态（如 278364/278364），复现 B6 里 300750 的 8 只输出
    const fake = `0000${i}0`;
    stocks.push({ code: fake, name: fake });
  }
  stocks.splice(Math.min(3, stocks.length), 0, { code, name, price: 1000.1 });
  return { summary: { total: stocks.length }, stocks, overallAnalysis: '多股包络', suggestions: ['关注'] };
}

const N = 50;

section('1. 单股输入：同一输入重复 N 次收敛结果恒定');
{
  const keyword = '600519';
  const raw = multiStockPayload('600519', '贵州茅台', 6); // 7 只
  const lens = new Set<number>();
  let codes = new Set<string>();
  for (let i = 0; i < N; i++) {
    // 每轮深拷贝，模拟「每次模型返回内容一致但对象不同」
    const conv = convergeSingleStockBundle(JSON.parse(JSON.stringify(raw)), keyword);
    lens.add(conv.bundle!.stocks.length);
    codes.add(String(conv.bundle!.stocks[0].code));
  }
  check(lens.size === 1 && lens.has(1), `600519 重复 ${N} 次 stocksLen 恒为 1`, [...lens]);
  check(codes.size === 1 && codes.has('600519'), '600519 重复 N 次命中的都是同一只', [...codes]);
  check(multiStockPayload('600519', '贵州茅台', 6).stocks.length === 7, '构造样本本身是 7 只（对照前提成立）');
}

section('2. 收敛不改写 L1 权威字段');
{
  const raw = multiStockPayload('600519', '贵州茅台', 6);
  const matchedBefore = raw.stocks.find((s) => s.code === '600519')!;
  const snapshot = JSON.stringify(matchedBefore);
  const conv = convergeSingleStockBundle(raw, '600519');
  const matchedAfter = conv.bundle!.stocks[0];
  check(conv.converged === true && conv.reason === 'unique_match', '收敛生效且原因为 unique_match', conv.reason);
  check(JSON.stringify(matchedAfter) === snapshot, '命中股票对象字段逐字未变（仅做数组切片）');
  check(matchedAfter === matchedBefore, '复用同一对象引用（无重建/无覆盖）');
  check(JSON.stringify(conv.bundle!.summary) === JSON.stringify(raw.summary), 'summary/overallAnalysis/suggestions 保持原包络');
  check(conv.bundle!.overallAnalysis === raw.overallAnalysis && conv.bundle!.suggestions.length === raw.suggestions.length, '包络其余字段原样保留');
}

section('3. 300750（8 只，含 code==name 伪条目）');
{
  const raw = multiStockPayload('300750', '宁德时代', 7); // 8 只
  const conv = convergeSingleStockBundle(raw, '300750');
  check(conv.bundle!.stocks.length === 1, '收敛为 1 只', conv.bundle!.stocks.length);
  check(String(conv.bundle!.stocks[0].code) === '300750', '命中 300750', conv.bundle!.stocks[0].code);
  check(conv.reason === 'unique_match', '原因 unique_match', conv.reason);
}

section('4. 简称/名称输入（精确优先、包含兜底）');
{
  const raw = { stocks: [{ code: '600519', name: '贵州茅台' }, { code: '000858', name: '五粮液' }] };
  const conv = convergeSingleStockBundle(JSON.parse(JSON.stringify(raw)), '茅台');
  check(conv.converged && conv.bundle!.stocks.length === 1 && conv.bundle!.stocks[0].code === '600519', '「茅台」唯一包含命中', conv.reason);
  const dup = { stocks: [{ code: '600519', name: '贵州茅台' }, { code: '600519', name: '贵州茅台' }] };
  const dupConv = convergeSingleStockBundle(dup, '600519');
  check(dupConv.reason === 'ambiguous' && dupConv.matchedCount === 2, '同码两条 → 明确判为歧义（不静默收敛）', { r: dupConv.reason, c: dupConv.matchedCount });
  check(dupConv.bundle!.stocks.length === 2, '歧义时不裁剪多股包络', dupConv.bundle!.stocks.length);
}

section('5. 命中不到：明确兜底，不静默收敛');
{
  const raw = { stocks: [{ code: '000001', name: '平安银行' }, { code: '601899', name: '紫金矿业' }] };
  const conv = convergeSingleStockBundle(raw, '600519');
  check(conv.reason === 'no_match' && conv.converged === false, '未命中 → no_match 且不收敛', conv.reason);
  check(conv.bundle!.stocks.length === 2, '未命中时保留原包络，交由调用方 warn', conv.bundle!.stocks.length);
  check(conv.stockRaw === raw.stocks[0], 'stockRaw 回退首条（显式兜底）');
}

section('6. 多股输入语义保持不变');
{
  check(isSingleStockKeyword('对比茅台和五粮液') === false, '「对比茅台和五粮液」判为多股输入');
  check(isSingleStockKeyword('600519和000858') === false, '两个代码判为多股输入');
  check(isSingleStockKeyword('600519') === true, '单代码判为单股输入');
  const raw = { stocks: [{ code: '600519', name: '贵州茅台' }, { code: '000858', name: '五粮液' }] };
  const conv = convergeSingleStockBundle(raw, '对比茅台和五粮液');
  check(conv.reason === 'multi_stock_input' && conv.converged === false, '多股输入不收敛', conv.reason);
  check(conv.bundle!.stocks.length === 2, '多股包络原样保留（语义未被破坏）', conv.bundle!.stocks.length);
  check(conv.stockRaw === raw.stocks[0], '多股输入仍取首条（沿用既有语义）');
}

section('7. 单只/扁平/空包络');
{
  const single = { stocks: [{ code: '600519', name: '贵州茅台' }] };
  check(convergeSingleStockBundle(single, '600519').reason === 'already_single', '本来就单只 → already_single');
  check(convergeSingleStockBundle(null, '600519').reason === 'no_stocks', '空包络 → no_stocks');
  check(convergeSingleStockBundle({ stocks: [{ code: '600519' }] }, '').reason === 'no_keyword', '空 keyword → no_keyword');
}

section('8. legacy 取包络方法已复用同一实现');
{
  const raw = multiStockPayload('600519', '贵州茅台', 6);
  const { bundle, stockRaw } = stockEvalService.extractBundleAndStock(JSON.parse(JSON.stringify(raw)), '600519');
  check(bundle!.stocks.length === 1, 'legacy extractBundleAndStock 输出单只', bundle!.stocks.length);
  check(String(stockRaw!.code) === '600519', 'legacy stockRaw 命中 600519', stockRaw!.code);
  const multi = stockEvalService.extractBundleAndStock(
    { stocks: [{ code: '600519', name: '贵州茅台' }, { code: '000858', name: '五粮液' }] },
    '对比茅台和五粮液',
  );
  check(multi.bundle!.stocks.length === 2, 'legacy 多股输入仍保留 2 只（未破坏既有语义）', multi.bundle!.stocks.length);
}

console.log(`\n===== 汇总: PASS ${passed} / FAIL ${failed} =====`);
process.exit(failed > 0 ? 1 : 0);
