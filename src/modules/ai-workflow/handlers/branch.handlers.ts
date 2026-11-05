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

export const BRANCH_CONDITION_HANDLERS: Record<string, BranchConditionHandler> = {
  'output.hasContent': {
    description: '上游输出有内容（非空数组 / 非空对象 / 非空字符串）',
    configKeys: [],
    evaluate: ({ ctx }) => hasContent(upstreamOf(ctx)),
  },
  'output.noContent': {
    description: '上游输出为空（空数组 / 空对象 / null）',
    configKeys: [],
    evaluate: ({ ctx }) => !hasContent(upstreamOf(ctx)),
  },
  'output.arrayNotEmpty': {
    description: '上游输出本身是数组且非空',
    configKeys: [],
    evaluate: ({ ctx }) => {
      const value = upstreamOf(ctx);
      return Array.isArray(value) && value.length > 0;
    },
  },
  'output.arrayEmpty': {
    description: '上游输出本身是空数组或不是数组',
    configKeys: [],
    evaluate: ({ ctx }) => {
      const value = upstreamOf(ctx);
      return !Array.isArray(value) || value.length === 0;
    },
  },
};

/** 条件 handler key 清单（定义期校验用，防止「存得进、跑不动」） */
export const BRANCH_CONDITION_KEYS = Object.keys(BRANCH_CONDITION_HANDLERS);

export function getBranchConditionHandler(key: string): BranchConditionHandler | null {
  return BRANCH_CONDITION_HANDLERS[String(key ?? '').trim()] ?? null;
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
