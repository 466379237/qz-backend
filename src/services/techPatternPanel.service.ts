import { logger } from '../utils/logger.js';
import { toBeijingIso } from '../config/timezone.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { TECH_PATTERN_JUDGE_WORKFLOW_KEY } from '../modules/ai-workflow/rollout.service.js';
import { stockEvalService } from '../modules/data-analysis/providers/business/stockEval.provider.js';
import {
  getLatestMap,
  isCheckFreshForNow,
  markSuccess,
  parseReusableResult,
} from './stockCheckLatest.service.js';

/**
 * 个人复盘「主力行为（洗盘/破位）」面板数据服务
 *
 * 口径（与用户确认 + 当天最新去重计划一致）：
 *   1) 同一用户 + 同一股票，当天 15:00 后已成功判定过 → 直接复用快照，不再调 LLM；
 *   2) 未命中才跑 tech_pattern_judge_v1（1 次 LLM），成功后登记到 stock_check_latest(scene=TECH_PATTERN)；
 *   3) 失败不登记，下次进入页面仍会重试；
 *   4) force=true 时强制重跑（手动「重算」）。
 *
 * 只读边界：本服务不写业务表，唯一的写是「当天最新检查登记」（复用既有去重体系）。
 */

/** 面板展示结构（前端只依赖这些字段） */
export interface TechPatternPanelResult {
  /** cache=当天复用；workflow=本次新跑 */
  source: 'cache' | 'workflow';
  stockCode: string;
  /** 结果更新时间（ISO；cache 时来自 last_success_at） */
  updatedAt: string | null;
  /** 日K截止日期 */
  dataAsOf: string | null;
  verdict: string;
  verdictLabel: string;
  isWashout: boolean;
  isBreakdown: boolean;
  fakeBreakdown: boolean;
  structureKey: string;
  structureLabel: string;
  confidence: number;
  /** 破位价：跌破该价视为有效破位 */
  breakLine: number | null;
  supportPrice: number | null;
  /** 最近压力线 */
  resistancePrice: number | null;
  resistanceSource: string | null;
  resistanceCandidates: Array<{ price: number; source: string }>;
  washoutEndHitCount: number;
  dataWarnings: string[];
}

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

function toNumber(value: unknown): number | null {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * 把工作流完整输出（或缓存快照）压缩成面板字段
 * 兼容两种输入：{ authoritative, dataWarnings } 与已扁平化的历史快照
 */
function toPanelResult(raw: any, source: 'cache' | 'workflow', updatedAt: string | null): TechPatternPanelResult {
  const auth = raw?.authoritative && typeof raw.authoritative === 'object' ? raw.authoritative : raw ?? {};
  const levels = auth?.levels && typeof auth.levels === 'object' ? auth.levels : {};
  const verdict = String(auth?.verdict ?? 'INSUFFICIENT_DATA');
  const washoutEndHitCount = Number(auth?.washoutEndHitCount ?? 0) || 0;
  const structureKey = String(auth?.structure?.key ?? 'NONE');
  const structureLabel = String(auth?.structure?.label ?? '未识别明确洗盘结构');
  const warnings = Array.isArray(raw?.dataWarnings)
    ? raw.dataWarnings.map((item: unknown) => String(item ?? '')).filter(Boolean)
    : [];

  return {
    source,
    stockCode: String(raw?.code ?? raw?.stockCode ?? ''),
    updatedAt,
    dataAsOf: raw?.dataAsOf != null ? String(raw.dataAsOf) : null,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict] ?? verdict,
    isWashout: verdict.startsWith('WASHOUT_') || washoutEndHitCount >= 3,
    isBreakdown: auth?.breakdown?.isBreakdown === true,
    fakeBreakdown: auth?.breakdown?.fakeBreakdown === true,
    structureKey,
    structureLabel,
    confidence: Number(auth?.confidence ?? 0) || 0,
    breakLine: toNumber(levels.breakLine),
    supportPrice: toNumber(levels.supportPrice),
    resistancePrice: toNumber(levels.resistancePrice),
    resistanceSource: levels.resistanceSource != null ? String(levels.resistanceSource) : null,
    resistanceCandidates: Array.isArray(levels.candidates)
      ? levels.candidates
        .map((item: any) => ({ price: toNumber(item?.price) ?? 0, source: String(item?.source ?? '') }))
        .filter((item: any) => item.price > 0)
      : [],
    washoutEndHitCount,
    dataWarnings: warnings,
  };
}

/**
 * 读取面板判断结果（缓存优先）
 * @param userId 当前用户
 * @param stockCode 6 位证券代码
 * @param force 手动强制重跑
 */
async function getPanelResult(
  userId: number,
  stockCode: string,
  force = false,
  /** 当前时间戳（毫秒）：真实调用不传；验证脚本可注入以覆盖 09:30 边界 */
  nowMs: number = Date.now(),
): Promise<TechPatternPanelResult> {
  const code = String(stockCode || '').trim();
  if (!/^\d{6}$/.test(code)) {
    throw new Error(`股票代码需为 6 位数字，收到: ${code || '(空)'}`);
  }

  // 1) 当天 15:00 后已成功 → 直接复用，不产生 LLM 调用
  if (!force) {
    const latest = await getLatestMap(userId, 'TECH_PATTERN', [code]);
    const row = latest.get(code);
    if (row && isCheckFreshForNow(row.validDate, nowMs)) {
      const cached = parseReusableResult(row);
      if (cached) {
        logger.info(`[tech-pattern-panel] 复用当天结果: user=${userId}, code=${code}, validDate=${row.validDate}`);
        return toPanelResult(cached, 'cache', toBeijingIso(row.lastSuccessAt));
      }
    }
  }

  // 2) 未命中：跑工作流（规则判定 + 1 次 LLM 叙述）
  const model = await stockEvalService.resolveStockEvalAiModel();
  const outcome = await runWorkflow({
    workflowKey: TECH_PATTERN_JUDGE_WORKFLOW_KEY,
    userId,
    triggerType: 'API',
    bizKey: code,
    input: { code, patternType: 'AUTO', modelId: Number(model.id) },
    expectedLlmCalls: 1,
  });

  if (outcome.status !== 'SUCCESS') {
    throw new Error(outcome.errorMessage || outcome.errorCodeName || '技术面判断工作流执行失败');
  }
  const output = outcome.output ?? {};
  const result = toPanelResult(output, 'workflow', toBeijingIso(new Date(nowMs)));

  // 3) 成功后登记当天最新（失败不登记，下次仍可重试）
  await markSuccess({
    userId,
    scene: 'TECH_PATTERN',
    stockCode: code,
    result: output,
    runId: outcome.runId,
    nowMs,
  });

  logger.info(`[tech-pattern-panel] 本次新算: user=${userId}, code=${code}, verdict=${result.verdict}, runId=${outcome.runId}`);
  return result;
}

export const techPatternPanelService = { getPanelResult };
