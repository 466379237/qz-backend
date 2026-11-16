import { stockPriceService } from '../../data-fetch/providers/stockPrice.provider.js';
import { stockHolderService } from '../../data-fetch/providers/stockHolder.provider.js';
import { stockMarginService } from '../../data-fetch/providers/stockMargin.provider.js';
import { strategyProvider } from '../../data-analysis/providers/strategy.provider.js';
import { logger } from '../../../utils/logger.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeHandler,
  type WorkflowNodeDef,
} from '../types.js';

/**
 * 数据齐全守卫（stock_eval_v1 结束前的「是否拿全数据」判断）
 *
 * 为什么需要它：stock_eval_v1 的权威快照取数发生在工作流开跑之前，取数失败会静默变成 null，
 * 模型只能写「暂无权威数据」。引擎与画布都明确禁止成环（成环只能在 max_steps 处被截断），
 * 所以「不齐 → 回去重新获取」不能用连线表达，改为在本节点内部做有限次重取：
 *   1) 只补缺失的维度，齐全时一次外部请求都不发；
 *   2) 每轮最多 2 轮、轮间 300ms，失败只告警不抛，避免把一次外部抖动放大成整条 run 失败；
 *   3) 补齐结果写进 output.dataAuthority，由下游 stockEvalAuthorityBackfill 优先消费；
 *   4) 仍不齐时按 onIncomplete 决定「留痕继续」或返回 block 终止 run。
 *
 * 语义边界：LLM 叙述在本节点之前已生成，重取只能修正回写后的权威数值字段，不会重写模型叙述。
 */

/** 允许检查的权威维度（与 input.authority 的键一一对应） */
const GUARD_DIMENSIONS = ['quote', 'holder', 'margin', 'strategy'] as const;
type GuardDimension = (typeof GUARD_DIMENSIONS)[number];

const DEFAULT_REQUIRED: GuardDimension[] = ['quote', 'holder', 'margin'];
const DEFAULT_MAX_ATTEMPTS = 2;
const MAX_ATTEMPTS_LIMIT = 3;
const RETRY_BACKOFF_MS = 300;

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 解析 required：兼容数组与逗号分隔字符串；未知维度直接拒绝，避免拼写错误被静默忽略 */
function parseRequired(raw: unknown): GuardDimension[] {
  if (raw === undefined || raw === null || raw === '') return [...DEFAULT_REQUIRED];
  const list = Array.isArray(raw)
    ? raw.map((item) => String(item ?? '').trim())
    : String(raw).split(/[,，、\s]+/).map((item) => item.trim());
  const result: GuardDimension[] = [];
  for (const item of list) {
    if (!item) continue;
    if (!(GUARD_DIMENSIONS as readonly string[]).includes(item)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        `stockEvalDataGuard 的 required 含未知维度 [${item}]（允许: ${GUARD_DIMENSIONS.join(' / ')}）`,
      );
    }
    if (!result.includes(item as GuardDimension)) result.push(item as GuardDimension);
  }
  return result.length ? result : [...DEFAULT_REQUIRED];
}

/** 重取轮数：脏值按默认值处理，并 clamp 到 1~3，防止外部请求被配置放大 */
function parseMaxAttempts(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_MAX_ATTEMPTS;
  return Math.min(MAX_ATTEMPTS_LIMIT, Math.max(1, Math.floor(value)));
}

function parseOnIncomplete(raw: unknown): 'continue' | 'fail' {
  return String(raw ?? '').trim() === 'fail' ? 'fail' : 'continue';
}

function isQuoteMissing(authority: Record<string, any>): boolean {
  const quote = authority.quote;
  return !isPlainObject(quote) || !Number.isFinite(Number(quote.price));
}

function isHolderMissing(authority: Record<string, any>): boolean {
  const holder = authority.holder;
  return !isPlainObject(holder) || holder.holderNum === null || holder.holderNum === undefined;
}

function isMarginMissing(authority: Record<string, any>): boolean {
  const margin = authority.margin;
  if (!isPlainObject(margin)) return true;
  return margin.marginBalance == null && margin.marginBuy == null && margin.shortBalance == null;
}

/** 战法只在「用户启用了战法」时才算必查；metas 为空视为不适用 */
function isStrategyMissing(authority: Record<string, any>): boolean {
  const strategy = authority.strategy;
  const metas = isPlainObject(strategy) ? strategy.metas : null;
  if (!Array.isArray(metas) || !metas.length) return false;
  return !isPlainObject(strategy) || strategy.signals == null;
}

function isDimensionMissing(dim: GuardDimension, authority: Record<string, any>): boolean {
  if (dim === 'quote') return isQuoteMissing(authority);
  if (dim === 'holder') return isHolderMissing(authority);
  if (dim === 'margin') return isMarginMissing(authority);
  return isStrategyMissing(authority);
}

/** 优先 identity.code；退化到入参里的 6 位数字关键词（不猜名称、不查库） */
function resolveCode(authority: Record<string, any>, input: Record<string, any>): string {
  const identity = isPlainObject(authority.identity) ? authority.identity : null;
  const identityCode = String(identity?.code ?? '').trim();
  if (/^\d{6}$/.test(identityCode)) return identityCode;
  const keyword = String(input.keyword ?? '').trim();
  return /^\d{6}$/.test(keyword) ? keyword : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RefetchParams {
  code: string;
  name: string;
  userId: number;
  strategy: Record<string, any> | null;
}

/**
 * 重取单个维度：失败只记 warn 返回 null，让守卫按「仍缺失」处理，
 * 不把外部数据源的抖动升级成 run 失败（否则灰度期一抖就整条链路挂掉）。
 */
async function refetchDimension(dim: GuardDimension, params: RefetchParams): Promise<any | null> {
  try {
    if (dim === 'quote') {
      return await stockPriceService.getRealtimeQuote(params.code);
    }
    if (dim === 'holder') {
      const trend = await stockHolderService.getHolderTrend(params.code);
      return trend?.latest ?? null;
    }
    if (dim === 'margin') {
      return await stockMarginService.getMarginInfo(params.code, params.name || null);
    }
    const metas = isPlainObject(params.strategy) && Array.isArray(params.strategy.metas)
      ? params.strategy.metas
      : [];
    if (!metas.length) return null;
    const block = await strategyProvider.analyzeBlock({
      code: params.code,
      userId: params.userId,
      strategyKeys: metas,
    });
    return { metas, signals: block?.signals ?? null };
  } catch (error: any) {
    logger.warn(`[ai-workflow] stockEvalDataGuard 重取 ${dim} 失败: code=${params.code}, error=${error?.message || error}`);
    return null;
  }
}

export const stockEvalDataGuardHandler: NodeHandler = async (node: WorkflowNodeDef, ctx: NodeContext) => {
  const config = isPlainObject(node.config) ? node.config : {};
  const required = parseRequired(config.required);
  const maxAttempts = parseMaxAttempts(config.maxAttempts);
  const onIncomplete = parseOnIncomplete(config.onIncomplete);

  const input = isPlainObject(ctx.input) ? ctx.input : {};
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  // 已有上游补齐结果时沿用，避免同一 run 内重复取数
  const authority: Record<string, any> = isPlainObject(prev.dataAuthority)
    ? { ...prev.dataAuthority }
    : (isPlainObject(input.authority) ? { ...input.authority } : {});

  const code = resolveCode(authority, input);
  const identity = isPlainObject(authority.identity) ? authority.identity : null;
  const name = String(identity?.name ?? '');
  const params: RefetchParams = {
    code,
    name,
    userId: Number(ctx.userId) || 0,
    strategy: isPlainObject(authority.strategy) ? authority.strategy : null,
  };

  const missingBefore = required.filter((dim) => isDimensionMissing(dim, authority));
  let attempts = 0;
  const fetched: GuardDimension[] = [];

  while (code && attempts < maxAttempts) {
    const missingNow = required.filter((dim) => isDimensionMissing(dim, authority));
    if (!missingNow.length) break;
    attempts += 1;
    for (const dim of missingNow) {
      const value = await refetchDimension(dim, params);
      if (value === null || value === undefined) continue;
      // 只接受「重取后确实齐全」的结果，避免把半截数据当成已补齐
      const probe = { ...authority, [dim]: value };
      if (isDimensionMissing(dim, probe)) continue;
      authority[dim] = value;
      if (!fetched.includes(dim)) fetched.push(dim);
    }
    if (required.some((dim) => isDimensionMissing(dim, authority))) {
      await sleep(RETRY_BACKOFF_MS);
    }
  }

  const missingAfter = required.filter((dim) => isDimensionMissing(dim, authority));
  const output = {
    ...prev,
    dataAuthority: authority,
    dataGuard: {
      handler: 'stockEvalDataGuard',
      code,
      required,
      missingBefore,
      missingAfter,
      attempts,
      fetched,
      checkedAt: new Date().toISOString(),
    },
  };

  if (onIncomplete === 'fail' && !code) {
    return {
      output,
      block: {
        code: ENGINE_ERRORS.DATA_INCOMPLETE.code,
        errorCode: ENGINE_ERRORS.DATA_INCOMPLETE.errorCode,
        message: '无法解析 6 位证券代码，无法校验权威数据是否齐全（检查 identity.code 或入参 keyword）',
      },
    };
  }

  if (onIncomplete === 'fail' && missingAfter.length) {
    return {
      output,
      block: {
        code: ENGINE_ERRORS.DATA_INCOMPLETE.code,
        errorCode: ENGINE_ERRORS.DATA_INCOMPLETE.errorCode,
        message: `权威数据仍缺失: ${missingAfter.join(', ')}（已重取 ${attempts} 轮）`,
      },
    };
  }

  return { output };
};
