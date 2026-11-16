import { collectPlaceholderIssues, sanitizePlaceholderFields } from '../../data-analysis/providers/aiMode.provider.js';
import * as stockEvalAuthority from '../../data-analysis/providers/business/stockEvalAuthority.js';
import { normalizeStockEvalEnums } from '../../data-analysis/providers/business/stockEvalNormalize.js';
import { logger } from '../../../utils/logger.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeHandler,
  type WorkflowNodeDef,
} from '../types.js';

/**
 * stockEval 规则节点 handler（拆解 T18 / T19）
 *
 * 安全边界：配置只能选 handlerKey + 白名单标量参数（引擎在定义期做键白名单校验），
 * 这里不解释任何表达式/脚本/模板；权威数据一律从 `ctx.input.authority` 读取，不写进节点 config。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 无上游输出时以本次执行入参作为输入（与 echo handler 语义一致，便于 start→rule 直连） */
function resolveInput(ctx: NodeContext): Record<string, any> {
  const source = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
  if (!isPlainObject(source)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点输入不是对象，无法执行规则 handler');
  }
  return source;
}

/** L1 权威字段清单：只对比这些字段，避免把 AI 叙述性字段算进「覆盖」统计 */
const PARSED_L1_FIELDS = [
  'code', 'name', 'price', 'changePct', 'volume', 'dataDate',
  'holderNum', 'holderNumChange', 'holderNumRatio', 'holderDataDate',
  'marginBalance', 'marginBalanceChangePct', 'marginBuy', 'shortBalance', 'marginDataDate',
];
const BUNDLE_L1_FIELDS = [
  'code', 'name', 'price', 'currentPrice', 'changePct', 'volume', 'dataDate',
  'holderNum', 'holderNumChange', 'holderNumRatio', 'holderDataDate',
  'marginBalance', 'marginBalanceChangePct', 'marginBuy', 'shortBalance', 'marginDataDate',
];

function sameValue(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  } catch {
    return a === b;
  }
}

interface OverwriteRecord {
  path: string;
  from: unknown;
  to: unknown;
}

/**
 * 上下文构建节点（拆解 T22 分流配套）
 *
 * 权威快照与提示词由 `stockEvalService.query()` 预先构建（与 legacy 共用同一份取数与拼装逻辑），
 * 本节点只做「透传 + 缺失即拒绝」，不在此处取数、不写 DB。
 * 输出为裸字符串，`llm.handler` 会直接当作用户输入使用。
 */
export const stockEvalBuildContextHandler: NodeHandler = async (_node, ctx) => {
  const prompt = typeof ctx.input?.prompt === 'string' ? ctx.input.prompt.trim() : '';
  if (!prompt) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'stockEvalBuildContext 缺少入参 prompt（应由 query() 预先构建上下文）',
    );
  }
  return { output: prompt };
};

/**
 * 权威字段回写（行情 / 股东 / 融资 / 战法 signal+values）
 * 输入：上游模型输出（兼容 {parsed,bundle} / llm 节点 {data} / 裸 parseResult）
 * 输出：回写后的结果 + backfill 明细（appliedFields / overwritten / strategyDimensions）
 */
export const stockEvalAuthorityBackfillHandler: NodeHandler = async (_node, ctx) => {
  const prev = resolveInput(ctx);
  const root: Record<string, any> = { ...prev };
  const data = isPlainObject(root.data) ? root.data : null;

  let bundle = isPlainObject(root.bundle) && Array.isArray(root.bundle.stocks)
    ? root.bundle
    : (Array.isArray(root.stocks) ? root : (data && Array.isArray(data.stocks) ? data : null));

  // 单股输入确定性收敛（与 legacy extractBundleAndStock 共用同一份纯函数）：
  // 模型偶尔对单股请求返回多只，若不收敛，下游契约/响应会把整包多股带出去，
  // 导致 L2 stocksLen 与 L4 稳定性永远无法稳定（B6 已定性为模型噪声）。
  const keyword = String((ctx.input as any)?.keyword ?? '');
  let convergedParsed: Record<string, any> | null = null;
  if (bundle) {
    const conv = stockEvalAuthority.convergeSingleStockBundle(bundle as any, keyword);
    bundle = conv.bundle as any;
    if (conv.reason === 'no_match' || conv.reason === 'ambiguous') {
      logger.warn(
        `[ai-workflow] stockEvalAuthorityBackfill 单股输入未能唯一匹配：keyword=${keyword}, reason=${conv.reason}, 候选=${conv.matchedCount}`,
      );
    }
    // 收敛生效时，模型自带的 parsed 很可能指向它多输出的第一只，改用命中那只，避免下游取错股票
    if (conv.converged) convergedParsed = conv.stockRaw;
  }

  const parsed = isPlainObject(root.parsed) && !convergedParsed
    ? root.parsed
    : (convergedParsed
      ?? (bundle?.stocks?.[0] && isPlainObject(bundle.stocks[0]) ? bundle.stocks[0] : null));

  if (!parsed && !bundle) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'stockEvalAuthorityBackfill 需要上游输出包含 parsed 对象或 stocks[]（无法定位回写目标）',
    );
  }

  // 枚举字段先按 legacy normalizeParsed 同口径归一（suggest/volumeChange/sectorLinked/priceStabilized），
  // 否则模型输出的整句（如 suggest=「关注下一期股东户数…」）会被 outputContractValidate 直接判失败。
  if (parsed) normalizeStockEvalEnums(parsed);
  if (bundle?.stocks?.length) {
    for (const stock of bundle.stocks) normalizeStockEvalEnums(stock);
  }

  // 流程内若经过 stockEvalDataGuard 补齐，优先用补齐后的快照；
  // 未加守卫时 dataAuthority 不存在，退化到 run 入参，行为与改造前完全一致
  const guardedAuthority = isPlainObject((prev as Record<string, any>).dataAuthority)
    ? (prev as Record<string, any>).dataAuthority as Record<string, any>
    : null;
  const authority = guardedAuthority ?? (isPlainObject(ctx.input.authority) ? ctx.input.authority : {});
  const identity = isPlainObject(authority.identity) ? authority.identity : null;
  const quote = isPlainObject(authority.quote) ? authority.quote : null;
  const holder = isPlainObject(authority.holder) ? authority.holder : null;
  const margin = isPlainObject(authority.margin) ? authority.margin : null;
  const strategy = isPlainObject(authority.strategy) ? authority.strategy : null;

  // 覆盖前快照，用于生成「被覆盖过」证据（trace 可查）
  const before = new Map<string, unknown>();
  if (parsed) {
    for (const field of PARSED_L1_FIELDS) before.set(`parsed.${field}`, parsed[field]);
  }
  if (bundle?.stocks?.[0]) {
    for (const field of BUNDLE_L1_FIELDS) before.set(`bundle.stocks[0].${field}`, bundle.stocks[0][field]);
  }

  const appliedFields: string[] = [];
  if (quote || identity) {
    if (parsed) stockEvalAuthority.backfillQuoteOnParsed(parsed as any, quote as any, identity as any);
    if (bundle) stockEvalAuthority.backfillQuoteOnBundle(bundle as any, quote as any, identity as any);
    appliedFields.push('quote');
  }
  if (holder) {
    if (parsed) stockEvalAuthority.backfillHolderOnParsed(parsed as any, holder as any);
    if (bundle) stockEvalAuthority.backfillHolderOnBundle(bundle as any, holder as any);
    appliedFields.push('holder');
  }
  if (margin) {
    if (parsed) stockEvalAuthority.backfillMarginOnParsed(parsed as any, margin as any);
    if (bundle) stockEvalAuthority.backfillMarginOnBundle(bundle as any, margin as any);
    appliedFields.push('margin');
  }

  let strategyDimensions: string[] = [];
  const strategyMetas = Array.isArray(strategy?.metas) ? strategy!.metas : [];
  const strategySignals = isPlainObject(strategy?.signals) ? strategy!.signals : null;
  if (strategyMetas.length && strategySignals) {
    const built = stockEvalAuthority.backfillStrategy(
      parsed as any,
      bundle as any,
      strategyMetas as any,
      strategySignals as any,
    );
    strategyDimensions = built.map((item) => item.dimension);
    appliedFields.push('strategy');
  }

  const overwritten: OverwriteRecord[] = [];
  if (parsed) {
    for (const field of PARSED_L1_FIELDS) {
      const path = `parsed.${field}`;
      if (!sameValue(before.get(path), parsed[field])) {
        overwritten.push({ path, from: before.get(path) ?? null, to: parsed[field] ?? null });
      }
    }
  }
  if (bundle?.stocks?.[0]) {
    for (const field of BUNDLE_L1_FIELDS) {
      const path = `bundle.stocks[0].${field}`;
      if (!sameValue(before.get(path), bundle.stocks[0][field])) {
        overwritten.push({ path, from: before.get(path) ?? null, to: bundle.stocks[0][field] ?? null });
      }
    }
  }
  if (strategyDimensions.length) {
    overwritten.push({
      path: 'parsed.strategyAnalysis',
      from: 'model_output',
      to: 'server_signal_contract',
    });
  }

  const output: Record<string, any> = { ...root };
  if (parsed) output.parsed = parsed;
  if (bundle) output.bundle = bundle;
  // llm 节点把解析结果放在 data 里；回写后同步，保证下游节点读 data 也能拿到权威值
  if (data && bundle) output.data = bundle;
  output.backfill = {
    source: 'server_authority',
    appliedFields,
    overwritten,
    strategyDimensions,
  };
  return { output };
};

/** 既有规则：纠偏重做最多 1 轮；默认按「provider 内已完成 1 轮」计算，避免重复计数 */
const DEFAULT_MAX_REDO = 1;
const DEFAULT_REDO_DONE = 1;

interface PlaceholderScanTarget {
  label: string;
  scan: Record<string, any>;
}

/**
 * 防占位防线第三层（拆解 T19 的 handler 形态）
 *
 * 输入：模型输出；输出：处理后的结果 + placeholder 明细（是否检出 / 是否触发重做 / 触发原因 / 置空数）。
 * 语义：
 *   - 未检出 → 直接放行；
 *   - 检出且 redoCount < maxRedo → 标记 redoTriggered（本轮不做净化，等价于「交给纠偏重做」）；
 *   - 检出且重做次数已用尽 → 按既有规则净化置空，但**不放行**（引擎写 FAILED trace 并终止 run）。
 */
export const placeholderSanitizeHandler: NodeHandler = async (node: WorkflowNodeDef, ctx: NodeContext) => {
  const config = isPlainObject(node.config) ? node.config : {};
  const onPlaceholder = String(config.onPlaceholder ?? '') === 'fail' ? 'fail' : 'sanitize';
  const maxRedo = Number.isFinite(Number(config.maxRedo)) && Number(config.maxRedo) >= 0
    ? Math.floor(Number(config.maxRedo))
    : DEFAULT_MAX_REDO;
  const redoCount = Number.isFinite(Number(ctx.input.placeholderRedoCount))
    ? Math.max(0, Math.floor(Number(ctx.input.placeholderRedoCount)))
    : DEFAULT_REDO_DONE;

  const prev = resolveInput(ctx);
  const targets: PlaceholderScanTarget[] = [];
  const seen = new Set<unknown>();
  const addTarget = (label: string, scan: Record<string, any>) => {
    if (seen.has(scan)) return;
    seen.add(scan);
    targets.push({ label, scan });
  };

  if (isPlainObject(prev.parsed)) {
    // parsed 的叙述字段与 stocks[0] 同构，包一层 stocks 复用同一套检测/净化实现
    addTarget('parsed', { stocks: [prev.parsed] });
  }
  if (isPlainObject(prev.bundle) && Array.isArray(prev.bundle.stocks)) {
    addTarget('bundle', prev.bundle);
  } else if (Array.isArray(prev.stocks)) {
    addTarget('bundle', prev);
  } else if (isPlainObject(prev.data) && Array.isArray(prev.data.stocks)) {
    addTarget('data', prev.data);
  }

  if (!targets.length) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'placeholderSanitize 需要上游输出包含 parsed / bundle / data.stocks[]（无法定位占位检测目标）',
    );
  }

  const issues = targets.flatMap((target) =>
    collectPlaceholderIssues(target.scan).map((issue) => ({
      target: `${target.label}.${issue.target}`,
      value: issue.value,
    })),
  );

  const base = { ...prev };
  if (!issues.length) {
    return {
      output: {
        ...base,
        placeholder: { detected: false, redoTriggered: false, redoCount, maxRedo, removedCount: 0, reason: [] },
      },
    };
  }

  // 重做额度未用尽：只报「触发重做」，不改写结果（重做由 aiMode.provider 的纠偏链路完成）
  if (redoCount < maxRedo) {
    const nextRedoCount = redoCount + 1;
    return {
      output: {
        ...base,
        placeholder: {
          detected: true,
          redoTriggered: true,
          redoCount: nextRedoCount,
          maxRedo,
          removedCount: 0,
          reason: issues.map((issue) => issue.target),
        },
      },
    };
  }

  // 重做后仍占位：按既有规则净化置空，但不放行
  let removedCount = 0;
  for (const target of targets) removedCount += sanitizePlaceholderFields(target.scan);
  const reasonText = issues.map((issue) => `${issue.target}=${issue.value}`).join('、');
  const message = onPlaceholder === 'fail'
    ? `占位内容检测不通过（onPlaceholder=fail），已拦截 ${issues.length} 个字段: ${reasonText}`
    : `纠偏重做 ${redoCount} 轮后仍存在占位内容，已净化置空 ${removedCount} 个字段但不放行: ${reasonText}`;

  return {
    output: {
      ...base,
      placeholder: {
        detected: true,
        redoTriggered: false,
        redoCount,
        maxRedo,
        removedCount,
        reason: issues.map((issue) => issue.target),
      },
    },
    block: {
      code: ENGINE_ERRORS.PLACEHOLDER_REMAINS.code,
      errorCode: ENGINE_ERRORS.PLACEHOLDER_REMAINS.errorCode,
      message,
    },
  };
};
