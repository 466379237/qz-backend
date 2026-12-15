/**
 * 通用技术面判断（tech_pattern_judge_v1）rule handler
 *
 * 边界：
 *   1) 只读取数与计算，不写任何业务表（筹码快照落库只在 chipDistributionService.getChipOverview 中，
 *      本 handler 刻意不调它，改用纯函数组合，避免 rule 节点产生业务写）；
 *   2) 权威字段（阶段/结构/破位/五维信号）全部由 rule 计算，LLM 只允许补充叙述；
 *   3) 数据缺失降级为 dataWarnings，不抛错，保证 run 不因单只标的缺数据整体失败。
 */

import { dataFetch } from '../../data-fetch/index.js';
import { chipDistributionService } from '../../../services/chipDistribution.service.js';
import { calcChipDistribution, classifyStage } from '../../../utils/chipIndicators.js';
import { calcFibonacciLevels, calcStockIndicators, calcSmaSeries } from '../../../utils/techIndicators.js';
import {
  assessTechPattern,
  normalizePatternType,
  type ChipProxyInput,
  type PatternKlineBar,
} from '../../../utils/techPatternRules.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeHandler,
} from '../types.js';

/** 筹码代理口径固定提示：必须在输出中显式声明，避免被当成官方逐价位数据 */
const CHIP_PROXY_WARNING = 'CHIP_PROXY: 筹码指标为日K换手衰减估算的代理口径，非官方逐价位数据';

function readInput(ctx: { input?: Record<string, any>; resolvedInputs?: Record<string, any> }): Record<string, any> {
  return { ...(ctx.input ?? {}), ...(ctx.resolvedInputs ?? {}) };
}

function toNum(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 组装判断所需 MA 序列（5/10/20/60/120/250） */
function buildMaSeries(klines: PatternKlineBar[]): Record<string, Array<number | null>> {
  return {
    '5': calcSmaSeries(klines, 5),
    '10': calcSmaSeries(klines, 10),
    '20': calcSmaSeries(klines, 20),
    '60': calcSmaSeries(klines, 60),
    '120': calcSmaSeries(klines, 120),
    '250': calcSmaSeries(klines, 250),
  };
}

/**
 * 取数 + 规则判定（只读）
 * 输入：{ code, patternType? }
 */
export const techPatternJudgeHandler: NodeHandler = async (_node, ctx) => {
  const input = readInput(ctx as any);
  const code = String(input.code ?? '').trim();
  if (!/^\d{6}$/.test(code)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `技术面判断需要 6 位证券代码，收到: ${code || '(空)'}`);
  }
  const patternType = normalizePatternType(input.patternType);
  const dataWarnings: string[] = [];

  // 日K：统一走 dataFetch 门面（含缓存/多源兜底，失败返回 success=false，不抛异常）
  const klineRes = await dataFetch.kline.getDaily({ code, limit: 320 });
  const klines = (klineRes.success && Array.isArray(klineRes.data) ? klineRes.data : []) as PatternKlineBar[];
  if (!klines.length) dataWarnings.push('NO_KLINE: 日K获取失败或为空，本次仅返回空判定');
  else if (klines.length < 30) dataWarnings.push(`KLINE_TOO_SHORT: 日K仅 ${klines.length} 根，不足以判定洗盘/破位`);

  const close = klines.length ? toNum(klines[klines.length - 1].close) : null;

  // 筹码代理：流通股本 + 日K → 分布 → 阶段（全部纯函数，无写库）
  let chip: ChipProxyInput | null = null;
  let chipStage: string | null = null;
  let chipStageReasons: string[] = [];
  const floatShares = await chipDistributionService.getFloatShares(code);
  if (!floatShares) {
    dataWarnings.push('NO_FLOAT_SHARES: 流通股本缺失，筹码代理指标不可用');
  } else if (klines.length >= 30 && close) {
    // 腾讯日K volume 单位为「手」，换算成股后再算换手衰减（与 chipDistribution.service 同口径）
    const window = klines.slice(-250).map((k) => ({ ...k, volume: (toNum(k.volume) ?? 0) * 100 }));
    const distribution = calcChipDistribution(window, floatShares, close);
    if (distribution) {
      chip = {
        profitRatio: distribution.profitRatio,
        concentration90: distribution.concentration90,
        peakPrice: distribution.peakPrice,
        avgCost: distribution.avgCost,
      };
      const stage = classifyStage(window, floatShares, distribution);
      chipStage = stage?.stage ?? null;
      chipStageReasons = Array.isArray(stage?.reasons) ? stage!.reasons : [];
      dataWarnings.push(CHIP_PROXY_WARNING);
    } else {
      dataWarnings.push('CHIP_INSUFFICIENT: 日K窗口不足，筹码分布无法估算');
    }
  }

  // 盘面维度与 SAR 当前无数据/未实现：显式标注，禁止模型自行补数
  dataWarnings.push('MARKET_DIMENSION_UNSUPPORTED: 缺少大盘/板块同步行情，盘面抗跌维度不判定');
  dataWarnings.push('SAR_NOT_IMPLEMENTED: SAR 未实现，破位判断以 MA/MACD/BOLL 为准');

  const indicators = calcStockIndicators(klines);
  // 斐波那契回撤位作为压力线候选（数据不足时 calcFibonacciLevels 返回 null）
  const fib = calcFibonacciLevels(klines);
  const assessment = assessTechPattern({
    patternType,
    klines,
    maSeries: buildMaSeries(klines),
    macd: indicators.macd,
    boll: indicators.boll,
    chip,
    chipStage,
    chipStageReasons,
    fib: fib ? { swingHigh: fib.swingHigh, swingLow: fib.swingLow, levels: fib.levels } : null,
  });

  const dataAsOf = klines.length ? String(klines[klines.length - 1].date ?? '') || null : null;

  return {
    output: {
      code,
      patternType,
      dataAsOf,
      authoritative: assessment,
      dataWarnings,
      dataSources: [
        { name: 'kline', ok: klineRes.success === true, source: klineRes.source ?? null },
        { name: 'floatShares', ok: Boolean(floatShares), source: floatShares ? 'eastmoney/tencent' : null },
        { name: 'chipProxy', ok: Boolean(chip), source: chip ? 'local-proxy' : null },
      ],
    },
  };
};

/** 结论码 → 中文标签（规则兜底叙述用） */
const VERDICT_LABELS: Record<string, string> = {
  BREAKDOWN_CONFIRMED: '有效破位',
  FAKE_BREAKDOWN: '假破位（诱空）',
  WASHOUT_END_CONFIRMED: '洗盘结束信号确认',
  WASHOUT_BOX: '箱体洗盘',
  WASHOUT_DESCENDING_TRIANGLE: '下降三角形洗盘',
  WASHOUT_ASCENDING_TRIANGLE: '上升三角形洗盘',
  WASHOUT_CONVERGING_TRIANGLE: '收敛三角形洗盘',
  DISTRIBUTION_RISK: '出货风险',
  NO_CLEAR_PATTERN: '未识别明确形态',
  INSUFFICIENT_DATA: '数据不足',
};

/**
 * 规则兜底叙述：LLM 输出截断/不可解析时，用规则证据生成可读结论
 * 目的：技术判断本身已由规则产出，叙述层失败不应让整条 run 失败
 */
function buildFallbackNarrative(authoritative: Record<string, any>): Record<string, any> {
  const verdict = String(authoritative?.verdict ?? 'NO_CLEAR_PATTERN');
  const label = VERDICT_LABELS[verdict] ?? verdict;
  const structure = (authoritative?.structure ?? {}) as Record<string, any>;
  const breakdown = (authoritative?.breakdown ?? {}) as Record<string, any>;
  const evidence = [
    ...(Array.isArray(structure.evidence) ? structure.evidence : []),
    ...(Array.isArray(breakdown.evidence) ? breakdown.evidence : []),
  ]
    .map((item: unknown) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, 4);
  const riskWarnings = (Array.isArray(authoritative?.riskFlags) ? authoritative.riskFlags : [])
    .map((item: any) => String(item?.message ?? '').trim())
    .filter(Boolean)
    .slice(0, 3);

  return {
    conclusion: `规则判定：${label}（置信度 ${authoritative?.confidence ?? 0}）`,
    evidence: evidence.length ? evidence : ['规则未产出可读证据，请查看 authoritative.metrics'],
    riskWarnings: riskWarnings.length ? riskWarnings : ['未命中明显风险项，仍需结合大盘与消息面复核'],
    operationAdvice: '仅技术面参考，不构成交易建议',
    source: 'rule-fallback',
  };
}

/**
 * 合并权威判定与 LLM 叙述
 * 输入：ctx.outputs.techPatternJudge（rule 权威）+ ctx.outputs.explain（llm 节点输出）
 * LLM 只能写 narrative 四个字段，任何权威字段都以 rule 结果为准；
 * LLM 输出不可用时降级为规则兜底叙述，run 仍判成功。
 */
export const techPatternFinalizeHandler: NodeHandler = async (_node, ctx) => {
  const judge = (ctx.outputs ?? {}).techPatternJudge as Record<string, any> | undefined;
  if (!judge || typeof judge !== 'object' || Array.isArray(judge)) {
    throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, '技术面判断最终汇总缺少 techPatternJudge 权威结果');
  }

  const explain = (ctx.outputs ?? {}).explain as Record<string, any> | undefined;
  const parsed = explain?.data;
  const payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, any>)
    : null;

  const conclusion = String(payload?.conclusion ?? '').trim();
  const operationAdvice = String(payload?.operationAdvice ?? '').trim();
  const evidence = Array.isArray(payload?.evidence)
    ? payload.evidence.map((item: unknown) => String(item ?? '').trim()).filter(Boolean)
    : [];
  const riskWarnings = Array.isArray(payload?.riskWarnings)
    ? payload.riskWarnings.map((item: unknown) => String(item ?? '').trim()).filter(Boolean)
    : [];

  const llmUsable = Boolean(conclusion) && evidence.length > 0 && riskWarnings.length > 0;
  const narrative = llmUsable
    ? {
      conclusion,
      evidence: evidence.slice(0, 6),
      riskWarnings: riskWarnings.slice(0, 6),
      operationAdvice: operationAdvice || '仅作技术面参考，不构成交易建议',
      source: 'llm',
    }
    : buildFallbackNarrative(judge.authoritative ?? {});

  const dataWarnings = Array.isArray(judge.dataWarnings) ? [...judge.dataWarnings] : [];
  if (!llmUsable) {
    dataWarnings.push('LLM_NARRATIVE_UNAVAILABLE: LLM 叙述不可用（截断或非 JSON），已用规则证据兜底');
  }

  return {
    output: {
      ...judge,
      dataWarnings,
      narrative,
      judgedAt: new Date().toISOString(),
    },
  };
};
