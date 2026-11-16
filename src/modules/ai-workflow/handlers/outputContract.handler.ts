import {
  STOCK_EVAL_SECTOR_LINKED_VALUES,
  STOCK_EVAL_STABILIZED_VALUES,
  STOCK_EVAL_SUGGEST_VALUES,
  STOCK_EVAL_VOLUME_CHANGE_VALUES,
} from '../../../constants/stockEval.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeHandler,
  type WorkflowNodeDef,
} from '../types.js';

/**
 * 业务输出契约校验（拆解 T20）
 *
 * 在 B3 通用 validate（requiredKeys/enums/expectArrayKey）之上补：
 *   必填字段集合、字段类型、枚举、数组长度、战法维度集合、持仓口径回退（pnlRatio/isProfit）。
 * 全部为声明式固定规则（仅允许白名单标量 config），不做表达式/脚本/模板解释。
 * 不通过 → 2001 OUTPUT_CONTRACT_INVALID，message 精确到字段路径。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim());
}

type FieldType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'string|null' | 'number|null' | 'object|null' | 'array|null';

/** stockEval parsed 的既有字段类型契约（与 StockEvalParsed 定义一致） */
const DEFAULT_TYPES: Record<string, FieldType> = {
  code: 'string',
  name: 'string',
  price: 'number|null',
  changePct: 'number|null',
  volume: 'string',
  volumeChange: 'string',
  industry: 'string',
  dataDate: 'string',
  summary: 'string',
  assessment: 'string',
  advice: 'string',
  sectorAnalysis: 'string',
  sectorLinked: 'string',
  trendAnalysis: 'string',
  mainForceAnalysis: 'string',
  priceStabilized: 'string',
  suggest: 'string',
  reason: 'string',
  roleViews: 'object|null',
  indicatorAnalysis: 'array|null',
  strategyAnalysis: 'array|null',
  holderNum: 'number|null',
  holderNumChange: 'number|null',
  holderNumRatio: 'number|null',
  holderDataDate: 'string|null',
  marginBalance: 'number|null',
  marginBalanceChangePct: 'number|null',
  marginBuy: 'number|null',
  shortBalance: 'number|null',
  marginDataDate: 'string|null',
};

const DEFAULT_ENUMS: Record<string, readonly string[]> = {
  suggest: STOCK_EVAL_SUGGEST_VALUES,
  volumeChange: STOCK_EVAL_VOLUME_CHANGE_VALUES,
  sectorLinked: STOCK_EVAL_SECTOR_LINKED_VALUES,
  priceStabilized: STOCK_EVAL_STABILIZED_VALUES,
};

/** 必填字段默认集合（与 legacy parseOk 的最低要求一致：code/name 必须存在且非空） */
const DEFAULT_REQUIRED_KEYS = ['code', 'name'];

/** suggest / advice / assessment 至少一个非空（legacy parseOk 的口径） */
const AT_LEAST_ONE_KEYS = ['suggest', 'advice', 'assessment'];

function typeMatches(value: unknown, type: FieldType): boolean {
  const nullable = type.endsWith('|null');
  const base = (nullable ? type.slice(0, -'|null'.length) : type) as 'string' | 'number' | 'boolean' | 'object' | 'array';
  if (value === null) return nullable;
  if (base === 'array') return Array.isArray(value);
  if (base === 'object') return typeof value === 'object' && !Array.isArray(value);
  if (base === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === base;
}

/** 定位契约主体：优先 parsed，其次 bundle.stocks[0]，最后上游对象本身 */
function resolveContractTarget(prev: Record<string, any>): { payload: Record<string, any>; prefix: string } {
  if (isPlainObject(prev.parsed)) return { payload: prev.parsed, prefix: 'parsed' };
  if (isPlainObject(prev.data) && isPlainObject(prev.data.parsed)) {
    return { payload: prev.data.parsed, prefix: 'data.parsed' };
  }
  if (Array.isArray(prev.stocks) && isPlainObject(prev.stocks[0])) {
    return { payload: prev.stocks[0], prefix: 'stocks[0]' };
  }
  if (isPlainObject(prev.bundle) && Array.isArray(prev.bundle.stocks) && isPlainObject(prev.bundle.stocks[0])) {
    return { payload: prev.bundle.stocks[0], prefix: 'bundle.stocks[0]' };
  }
  if (isPlainObject(prev.data) && Array.isArray(prev.data.stocks) && isPlainObject(prev.data.stocks[0])) {
    return { payload: prev.data.stocks[0], prefix: 'data.stocks[0]' };
  }
  return { payload: prev, prefix: 'output' };
}

/**
 * 业务契约校验 handler
 * 通过 → 返回 output（附带 contract 校验摘要）；不通过 → 2001 且 message 带字段路径
 */
export const outputContractValidateHandler: NodeHandler = async (node: WorkflowNodeDef, ctx: NodeContext) => {
  const config = isPlainObject(node.config) ? node.config : {};
  const prev = ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
  if (!isPlainObject(prev)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'outputContractValidate 的上游输出不是对象，无法做业务契约校验');
  }
  const { payload, prefix } = resolveContractTarget(prev);

  const requiredKeys = Array.isArray(config.requiredKeys)
    ? config.requiredKeys.map((key: unknown) => String(key))
    : DEFAULT_REQUIRED_KEYS;
  const enums: Record<string, readonly string[]> = isPlainObject(config.enums)
    ? Object.fromEntries(
      Object.entries(config.enums).map(([key, value]) => [key, Array.isArray(value) ? value.map((v) => String(v)) : []]),
    )
    : DEFAULT_ENUMS;
  const arrayLength: Record<string, any> = isPlainObject(config.arrayLength) ? config.arrayLength : {};
  const skipTypeCheck = config.skipTypeCheck === true;

  const checkedFields: string[] = [];
  const derived: string[] = [];
  const fail = (message: string): never => {
    throw WorkflowError.from(ENGINE_ERRORS.OUTPUT_CONTRACT_INVALID, message);
  };

  // 1) 必填字段集合
  for (const key of requiredKeys) {
    const path = `${prefix}.${key}`;
    checkedFields.push(path);
    if (isBlank(payload[key])) fail(`字段缺失（必填）: ${path}`);
  }

  // legacy 口径：suggest / advice / assessment 至少一个非空
  if (requiredKeys.length === DEFAULT_REQUIRED_KEYS.length && requiredKeys[0] === DEFAULT_REQUIRED_KEYS[0]) {
    const present = AT_LEAST_ONE_KEYS.filter((key) => !isBlank(payload[key]));
    checkedFields.push(`${prefix}.{${AT_LEAST_ONE_KEYS.join('|')}}`);
    if (!present.length) {
      fail(`字段缺失（必填，至少一个非空）: ${prefix}.${AT_LEAST_ONE_KEYS.join(' / ')}`);
    }
  }

  // 2) 字段类型
  if (!skipTypeCheck) {
    for (const [key, type] of Object.entries(DEFAULT_TYPES)) {
      if (payload[key] === undefined) continue;
      const path = `${prefix}.${key}`;
      checkedFields.push(path);
      if (!typeMatches(payload[key], type)) {
        fail(`字段类型不合法: ${path} 期望 ${type}，实际 ${Array.isArray(payload[key]) ? 'array' : typeof payload[key]}`);
      }
    }
  }

  // 3) 枚举（null/空串视为未提供，必填由 requiredKeys 负责）
  for (const [key, allowed] of Object.entries(enums)) {
    if (isBlank(payload[key])) continue;
    const path = `${prefix}.${key}`;
    checkedFields.push(path);
    if (!allowed.includes(String(payload[key]))) {
      fail(`字段不在枚举内: ${path} 允许 [${allowed.join(' / ')}]，实际 ${String(payload[key])}`);
    }
  }

  // 4) 股票代码与请求股票一致（期望值来自入参 authority.identity / expectedCode / keyword）
  const expectedCode = String(
    ctx.input.expectedCode
    ?? (isPlainObject(ctx.input.authority) && isPlainObject(ctx.input.authority.identity) ? ctx.input.authority.identity.code : '')
    ?? '',
  ).trim();
  if (expectedCode && String(payload.code ?? '').trim() !== expectedCode) {
    const path = `${prefix}.code`;
    checkedFields.push(path);
    fail(`字段与请求股票不一致: ${path} 期望 ${expectedCode}，实际 ${String(payload.code ?? '')}`);
  }

  // 5) 数组长度 + 战法维度集合
  for (const [key, rule] of Object.entries(arrayLength)) {
    if (payload[key] === undefined || payload[key] === null) continue;
    const path = `${prefix}.${key}`;
    checkedFields.push(path);
    if (!Array.isArray(payload[key])) fail(`字段类型不合法: ${path} 期望 array，实际 ${typeof payload[key]}`);
    const list = payload[key] as unknown[];
    if (isPlainObject(rule) && Number.isFinite(Number(rule.exact)) && list.length !== Number(rule.exact)) {
      fail(`字段数组长度不合法: ${path} 期望 ${Number(rule.exact)} 条，实际 ${list.length} 条`);
    }
    if (isPlainObject(rule) && Number.isFinite(Number(rule.min)) && list.length < Number(rule.min)) {
      fail(`字段数组长度不合法: ${path} 期望 ≥${Number(rule.min)} 条，实际 ${list.length} 条`);
    }
    if (isPlainObject(rule) && Number.isFinite(Number(rule.max)) && list.length > Number(rule.max)) {
      fail(`字段数组长度不合法: ${path} 期望 ≤${Number(rule.max)} 条，实际 ${list.length} 条`);
    }
  }

  const metas = isPlainObject(ctx.input.authority) && isPlainObject(ctx.input.authority.strategy)
    && Array.isArray(ctx.input.authority.strategy.metas)
    ? ctx.input.authority.strategy.metas as any[]
    : [];
  if (config.strategyDimensions !== false && metas.length) {
    const expected = metas.map((meta) => String(meta?.strategyKey ?? '')).filter(Boolean);
    const actual = Array.isArray(payload.strategyAnalysis)
      ? payload.strategyAnalysis.map((item: any) => String(item?.dimension ?? '')).filter(Boolean)
      : [];
    const path = `${prefix}.strategyAnalysis`;
    checkedFields.push(path);
    const missing = expected.filter((key) => !actual.includes(key));
    const extra = actual.filter((key) => !expected.includes(key));
    if (missing.length || extra.length) {
      fail(
        `战法维度与启用战法不一致: ${path} 期望 [${expected.join(' / ')}]，实际 [${actual.join(' / ')}]`
        + `${missing.length ? `；缺少 ${missing.join(' / ')}` : ''}${extra.length ? `；多余 ${extra.join(' / ')}` : ''}`,
      );
    }
  }

  // 6) 持仓口径回退：pnlRatio 缺失按 0 处理，isProfit 缺失回退 pnlRatio >= 0（既有口径）
  if (config.holdingContract !== false) {
    const holding = isPlainObject(payload.holding) ? payload.holding : (payload.pnlRatio !== undefined ? payload : null);
    if (holding) {
      const base = holding === payload ? prefix : `${prefix}.holding`;
      if (holding.pnlRatio === undefined || holding.pnlRatio === null || !Number.isFinite(Number(holding.pnlRatio))) {
        holding.pnlRatio = 0;
        derived.push(`${base}.pnlRatio=0（缺失回退）`);
      }
      if (holding.isProfit === undefined || holding.isProfit === null) {
        holding.isProfit = Number(holding.pnlRatio) >= 0;
        derived.push(`${base}.isProfit=${holding.isProfit}（回退 pnlRatio>=0）`);
      }
    }
  }

  return {
    output: {
      ...prev,
      contract: { valid: true, prefix, checkedFields, derived },
    },
  };
};
