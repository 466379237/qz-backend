import { readVariablePath } from '../runtime.js';
import { ENGINE_ERRORS, WorkflowError, type NodeContext, type WorkflowEdgeDef, type WorkflowNodeDef } from '../types.js';

/**
 * branch 边条件 handler 注册表（C-B）
 *
 * 口径与 rule handler 一致：**配置只能选 handler_key，不能写表达式/脚本**。
 * 这里刻意只收「读上游输出、判断有/无」这类通用条件，业务阈值类条件应由后续批次
 * 以新增 handler 的方式登记（每个 handler 的语义在代码里可审计），不接受前端传表达式。
 *
 * 约束：同一个 branch 节点的所有出边共享该节点的 config，因此同一节点内的条件应当同类
 * （例如 hasItems / noItems 组合），否则会出现「参数被另一条边复用」的歧义。
 */

export type BranchConditionEvaluator = (args: {
  node: WorkflowNodeDef;
  edge: WorkflowEdgeDef;
  ctx: NodeContext;
}) => boolean | Promise<boolean>;

export interface BranchConditionHandler {
  /** 语义说明（写进定义期报错与文档，便于运营理解） */
  description: string;
  /** 允许在 branch 节点 config 里出现的参数键（当前全部无条件参数，保留扩展位） */
  configKeys: readonly string[];
  /**
   * 允许在「边」的 conditionArgs 里出现的参数键（C-B1）。
   * 变量型条件统一为 source / value / values，仍走白名单，不开表达式后门。
   */
  argKeys: readonly string[];
  evaluate: BranchConditionEvaluator;
}

/** 取上游输出：优先 prevOutput，其次 input（start 后直接接 branch 的场景） */
function upstreamOf(ctx: NodeContext): any {
  return ctx.prevOutput !== undefined && ctx.prevOutput !== null ? ctx.prevOutput : ctx.input;
}

/** 「有内容」判定：直接数组 / 数组字段非空 / 非空对象 / 非空字符串 */
function hasContent(value: any): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (!keys.length) return false;
    // 对象里有数组时以数组是否非空为准（例如 { stocks: [] } 视为「没有内容」）
    const arrays = keys.filter((key) => Array.isArray((value as Record<string, any>)[key]));
    if (arrays.length) return arrays.some((key) => (value as Record<string, any>)[key].length > 0);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// C-B1 变量型条件
//
// 只读「变量 / input 路径」，值比较走固定 handler；source 缺失或路径不存在一律
// BRANCH_INPUT_MISSING（字段级带 node / edge / var），不允许用表达式兜底。
// ---------------------------------------------------------------------------

function conditionArgsOf(edge: WorkflowEdgeDef): Record<string, any> {
  const args = edge.conditionArgs;
  return args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, any> : {};
}

/** source 是变量/入参路径（vars.xxx / input.xxx / item / index） */
function sourceOf(node: WorkflowNodeDef, edge: WorkflowEdgeDef): string {
  const source = String(conditionArgsOf(edge).source ?? '').trim();
  if (!source) {
    throw WorkflowError.from(
      ENGINE_ERRORS.BRANCH_INPUT_MISSING,
      'BRANCH_INPUT_MISSING: node=' + node.nodeKey + ', edge=' + edgeKeyOf(edge) + ', var=(空)（conditionArgs 缺少 source）',
    );
  }
  return source;
}

function readSource(node: WorkflowNodeDef, edge: WorkflowEdgeDef, ctx: NodeContext): { source: string; value: any } {
  const source = sourceOf(node, edge);
  const lookup = readVariablePath(source, { vars: ctx.vars, input: ctx.input, iteration: ctx.iteration });
  if (!lookup.found) {
    throw WorkflowError.from(
      ENGINE_ERRORS.BRANCH_INPUT_MISSING,
      'BRANCH_INPUT_MISSING: node=' + node.nodeKey + ', edge=' + edgeKeyOf(edge) + ', var=' + source +
        '（' + (lookup.scope || 'vars') + ' 作用域中不存在）',
    );
  }
  return { source, value: lookup.value };
}

/** 严格相等：原始类型直接比，对象/数组按稳定 JSON 比（避免 [1] 与 ['1'] 混为一谈） */
function isSameValue(left: any, right: any): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function numericOf(value: any): number | null {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function typeMismatch(node: WorkflowNodeDef, edge: WorkflowEdgeDef, source: string, detail: string): WorkflowError {
  return WorkflowError.from(
    ENGINE_ERRORS.BRANCH_INPUT_MISSING,
    'BRANCH_INPUT_MISSING: node=' + node.nodeKey + ', edge=' + edgeKeyOf(edge) + ', var=' + source + '（' + detail + '）',
  );
}

export const BRANCH_CONDITION_HANDLERS: Record<string, BranchConditionHandler> = {
  'output.hasContent': {
    description: '上游输出有内容（非空数组 / 非空对象 / 非空字符串）',
    configKeys: [],
    argKeys: [],
    evaluate: ({ ctx }) => hasContent(upstreamOf(ctx)),
  },
  'output.noContent': {
    description: '上游输出为空（空数组 / 空对象 / null）',
    configKeys: [],
    argKeys: [],
    evaluate: ({ ctx }) => !hasContent(upstreamOf(ctx)),
  },
  'output.arrayNotEmpty': {
    description: '上游输出本身是数组且非空',
    configKeys: [],
    argKeys: [],
    evaluate: ({ ctx }) => {
      const value = upstreamOf(ctx);
      return Array.isArray(value) && value.length > 0;
    },
  },
  'output.arrayEmpty': {
    description: '上游输出本身是空数组或不是数组',
    configKeys: [],
    argKeys: [],
    evaluate: ({ ctx }) => {
      const value = upstreamOf(ctx);
      return !Array.isArray(value) || value.length === 0;
    },
  },
  'var.equals': {
    description: '变量 == 指定值',
    configKeys: [],
    argKeys: ['source', 'value'],
    evaluate: ({ node, edge, ctx }) => {
      const { value } = readSource(node, edge, ctx);
      return isSameValue(value, conditionArgsOf(edge).value);
    },
  },
  'var.notEquals': {
    description: '变量 != 指定值',
    configKeys: [],
    argKeys: ['source', 'value'],
    evaluate: ({ node, edge, ctx }) => {
      const { value } = readSource(node, edge, ctx);
      return !isSameValue(value, conditionArgsOf(edge).value);
    },
  },
  'var.exists': {
    description: '变量/入参路径存在且非 null',
    configKeys: [],
    argKeys: ['source'],
    evaluate: ({ node, edge, ctx }) => {
      const { value } = readSource(node, edge, ctx);
      return value !== undefined && value !== null;
    },
  },
  'var.in': {
    description: '变量命中白名单数组',
    configKeys: [],
    argKeys: ['source', 'values'],
    evaluate: ({ node, edge, ctx }) => {
      const { source, value } = readSource(node, edge, ctx);
      const values = conditionArgsOf(edge).values;
      if (!Array.isArray(values)) throw typeMismatch(node, edge, source, 'conditionArgs.values 必须是数组');
      return values.some((item) => isSameValue(value, item));
    },
  },
  'var.enum': {
    description: '变量属于枚举白名单（语义与 var.in 一致，单独登记便于审计）',
    configKeys: [],
    argKeys: ['source', 'values'],
    evaluate: ({ node, edge, ctx }) => {
      const { source, value } = readSource(node, edge, ctx);
      const values = conditionArgsOf(edge).values;
      if (!Array.isArray(values)) throw typeMismatch(node, edge, source, 'conditionArgs.values 必须是数组');
      return values.some((item) => isSameValue(value, item));
    },
  },
  'var.gte': {
    description: '变量 >= 指定值（数值比较）',
    configKeys: [],
    argKeys: ['source', 'value'],
    evaluate: ({ node, edge, ctx }) => {
      const { source, value } = readSource(node, edge, ctx);
      const left = numericOf(value);
      const right = numericOf(conditionArgsOf(edge).value);
      if (left === null || right === null) throw typeMismatch(node, edge, source, 'source 或 value 不是数值');
      return left >= right;
    },
  },
  'var.lte': {
    description: '变量 <= 指定值（数值比较）',
    configKeys: [],
    argKeys: ['source', 'value'],
    evaluate: ({ node, edge, ctx }) => {
      const { source, value } = readSource(node, edge, ctx);
      const left = numericOf(value);
      const right = numericOf(conditionArgsOf(edge).value);
      if (left === null || right === null) throw typeMismatch(node, edge, source, 'source 或 value 不是数值');
      return left <= right;
    },
  },
};

/** 条件 handler key 清单（定义期校验用，防止「存得进、跑不动」） */
export const BRANCH_CONDITION_KEYS = Object.keys(BRANCH_CONDITION_HANDLERS);

export function getBranchConditionHandler(key: string): BranchConditionHandler | null {
  return BRANCH_CONDITION_HANDLERS[String(key ?? '').trim()] ?? null;
}

/**
 * 定义期校验边的条件参数（C-B1）
 *
 * 目的：把「存得进、跑不动」挡在发布前。这里只校验白名单键与必需参数，
 * 不执行任何表达式；source 的路径是否真的存在只能在运行时判断（VAR_MISSING）。
 */
export function validateBranchConditionArgs(node: WorkflowNodeDef, edge: WorkflowEdgeDef): void {
  const conditionKey = String(edge.conditionKey ?? '').trim();
  const handler = getBranchConditionHandler(conditionKey);
  if (!handler) return; // 缺失 handler 由调用方用 MISSING_HANDLER 风格的报错处理
  const args = conditionArgsOf(edge);
  const edgeKey = edgeKeyOf(edge);

  for (const key of Object.keys(args)) {
    if (!handler.argKeys.includes(key)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'branch 节点 ' + node.nodeKey + ' 的边 ' + edgeKey + ' 含未知条件参数 [' + key + ']（' + conditionKey +
          ' 允许: ' + (handler.argKeys.length ? handler.argKeys.join(', ') : '无') + '；不接受表达式）',
      );
    }
  }

  if (handler.argKeys.includes('source') && !String(args.source ?? '').trim()) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'branch 节点 ' + node.nodeKey + ' 的边 ' + edgeKey + ' 缺少必需参数 source（如 vars.xxx / input.xxx）',
    );
  }
  if (handler.argKeys.includes('value') && args.value === undefined) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'branch 节点 ' + node.nodeKey + ' 的边 ' + edgeKey + ' 缺少必需参数 value',
    );
  }
  if (handler.argKeys.includes('values') && !Array.isArray(args.values)) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'branch 节点 ' + node.nodeKey + ' 的边 ' + edgeKey + ' 的 values 必须是数组',
    );
  }
  if ((conditionKey === 'var.gte' || conditionKey === 'var.lte') && args.value !== undefined) {
    if (!Number.isFinite(Number(args.value))) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'branch 节点 ' + node.nodeKey + ' 的边 ' + edgeKey + ' 的 value 必须是数值（' + conditionKey + '）',
      );
    }
  }
}

/** branch 节点是否允许带 config（当前所有条件 handler 都无参数，config 只允许空对象） */
export const BRANCH_NODE_CONFIG_KEYS: readonly string[] = [];

/** 单条边的求值记录（写进 trace，说明「这条边求值了、是否命中」） */
export interface BranchEvaluationRecord {
  edgeKey: string;
  conditionKey: string;
  label: string;
  priority: number;
  matched: boolean;
}

/** branch 选择结果（nextNodeKey 是唯一会被执行的分支） */
export interface BranchDecision {
  nodeKey: string;
  evaluated: BranchEvaluationRecord[];
  matchedEdgeKey: string;
  nextNodeKey: string;
  defaulted: boolean;
  /** 因短路而未求值的非默认边（trace 证据：其余未执行） */
  notEvaluated: string[];
}

/** 边的稳定标识（与 normalizeEdge 的默认规则一致） */
export function edgeKeyOf(edge: WorkflowEdgeDef): string {
  return edge.edgeKey || edge.from + '->' + edge.to;
}

/**
 * branch 选边（纯函数，不落库、不调 LLM，可离线单测）
 *
 * 语义：按 priority 升序，跳过 default 边逐条求值，第一条命中即短路；
 *      全部未命中走唯一 default 边（定义期已强校验恰有 1 条）。
 */
export async function selectBranchEdge(
  node: WorkflowNodeDef,
  edges: WorkflowEdgeDef[],
  ctx: NodeContext,
): Promise<BranchDecision> {
  const ordered = [...edges].sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0));
  const evaluated: BranchEvaluationRecord[] = [];
  const defaultEdge = ordered.find((edge) => edge.isDefault === true) ?? null;

  for (let index = 0; index < ordered.length; index += 1) {
    const edge = ordered[index];
    if (edge.isDefault) continue;
    const edgeKey = edgeKeyOf(edge);
    const conditionKey = String(edge.conditionKey ?? '').trim();
    const handler = getBranchConditionHandler(conditionKey);
    if (!handler) {
      // 定义期已校验；运行时兜底（防止绕过保存直接改库）
      throw WorkflowError.from(
        ENGINE_ERRORS.MISSING_HANDLER,
        'branch 边条件 handler 未注册: ' + conditionKey + '（节点 ' + node.nodeKey + '，边 ' + edgeKey + '）',
      );
    }
    const matched = Boolean(await handler.evaluate({ node, edge, ctx }));
    evaluated.push({ edgeKey, conditionKey, label: edge.label ?? '', priority: Number(edge.priority ?? 0), matched });
    if (matched) {
      const notEvaluated = ordered.slice(index + 1).filter((item) => !item.isDefault).map(edgeKeyOf);
      return {
        nodeKey: node.nodeKey,
        evaluated,
        matchedEdgeKey: edgeKey,
        nextNodeKey: edge.to,
        defaulted: false,
        notEvaluated,
      };
    }
  }

  if (!defaultEdge) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'branch 节点 ' + node.nodeKey + ' 没有 default 边，且所有条件均未命中',
    );
  }
  return {
    nodeKey: node.nodeKey,
    evaluated,
    matchedEdgeKey: edgeKeyOf(defaultEdge),
    nextNodeKey: defaultEdge.to,
    defaulted: true,
    notEvaluated: [],
  };
}
