import { readVariablePath, type VariableScope } from './runtime.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type WorkflowNodeDef,
} from './types.js';

/**
 * 批量容器纯函数（C-C1 / C-C3）
 *
 * 为什么单独抽文件：容器配置校验、source 解析、聚合顺序都必须在保存期与运行期共用同一口径，
 * 且要能脱库单测。「array 按输入序（不是完成序）」正是靠这里的聚合函数保证的——
 * 执行器只负责按下标回填结果数组，聚合永远按 0..n-1 读取。
 */

/** 容器内单项失败策略（与节点级 onError 的语义分开：这里管「整项失败」，节点级管「单个节点失败」） */
export const BATCH_ON_ITEM_ERRORS = ['fail', 'skip', 'continue', 'fallback'] as const;
export type BatchOnItemError = (typeof BATCH_ON_ITEM_ERRORS)[number];

export const BATCH_AGGREGATE_TYPES = ['array', 'mergeByKey', 'summaryVar'] as const;
export type BatchAggregateType = (typeof BATCH_AGGREGATE_TYPES)[number];

export interface BatchAggregateConfig {
  type: BatchAggregateType;
  /** mergeByKey：按 item 结果里的哪个字段合并 */
  key?: string;
  /** summaryVar：把汇总结果写入哪个 run 变量 */
  var?: string;
}

export interface BatchNodeConfig {
  /** 必填：数组来源变量路径（vars.stocks / input.stocks / item.children） */
  sourceVar: string;
  /** 迭代项注入名，默认 item（仅用于说明与 trace，实际读取统一走 iteration.item） */
  itemVar: string;
  /** 并发上限；null 表示取 definition.limits.maxConcurrency，再缺省 4 */
  concurrency: number | null;
  onItemError: BatchOnItemError;
  aggregate: BatchAggregateConfig;
  /** 最多允许的项数；null 表示取 definition.limits.batchMaxItems */
  maxItems: number | null;
}

/** batch 节点 config 允许的顶层键（保存期白名单） */
export const BATCH_NODE_CONFIG_KEYS: readonly string[] = [
  'sourceVar', 'itemVar', 'concurrency', 'onItemError', 'aggregate', 'maxItems',
];

function invalid(nodeKey: string, message: string): WorkflowError {
  return WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' ' + message);
}

function normalizeBatchAggregate(raw: unknown, nodeKey: string): BatchAggregateConfig {
  if (raw === undefined || raw === null) return { type: 'array' };
  if (typeof raw === 'string') {
    const text = raw.trim() as BatchAggregateType;
    if (!BATCH_AGGREGATE_TYPES.includes(text)) {
      throw invalid(nodeKey, '的 aggregate 必须是 ' + BATCH_AGGREGATE_TYPES.join(' / ') + '（当前 ' + raw + '）');
    }
    if (text === 'mergeByKey') throw invalid(nodeKey, '的 aggregate=mergeByKey 必须用对象形式并指定 key 字段');
    if (text === 'summaryVar') throw invalid(nodeKey, '的 aggregate=summaryVar 必须用对象形式并指定 var 字段');
    return { type: text };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid(nodeKey, '的 aggregate 必须是字符串或对象');
  }
  const source = raw as Record<string, any>;
  for (const key of Object.keys(source)) {
    if (!['type', 'key', 'var'].includes(key)) {
      throw invalid(nodeKey, '的 aggregate 含未知字段 [' + key + ']（允许: type, key, var）');
    }
  }
  const type = String(source.type ?? '').trim() as BatchAggregateType;
  if (!BATCH_AGGREGATE_TYPES.includes(type)) {
    throw invalid(nodeKey, '的 aggregate.type 必须是 ' + BATCH_AGGREGATE_TYPES.join(' / ') + '（当前 ' + String(source.type) + '）');
  }
  const key = source.key === undefined || source.key === null ? '' : String(source.key).trim();
  const varName = source.var === undefined || source.var === null ? '' : String(source.var).trim();
  if (type === 'mergeByKey' && !key) throw invalid(nodeKey, '的 aggregate=mergeByKey 必须指定 key（如 stockCode）');
  if (type === 'summaryVar' && !varName) throw invalid(nodeKey, '的 aggregate=summaryVar 必须指定 var（写入哪个变量）');
  if (type !== 'mergeByKey' && key) throw invalid(nodeKey, '的 aggregate 含 key 但 type 不是 mergeByKey');
  if (type !== 'summaryVar' && varName) throw invalid(nodeKey, '的 aggregate 含 var 但 type 不是 summaryVar');
  return { type, key: key || undefined, var: varName || undefined };
}

/**
 * 规范化容器配置（保存期与运行期共用）
 * 所有非法定义都在保存期以节点级报错拒绝，不产生 run。
 */
export function normalizeBatchConfig(node: WorkflowNodeDef): BatchNodeConfig {
  const config = (node.config ?? {}) as Record<string, any>;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw invalid(node.nodeKey, '的 config 必须是对象');
  }

  const sourceVar = String(config.sourceVar ?? '').trim();
  if (!sourceVar) throw invalid(node.nodeKey, '是批量容器，config.sourceVar 必填（如 vars.stocks）');

  const itemVar = String(config.itemVar ?? 'item').trim() || 'item';
  if (/[.\s]/.test(itemVar)) throw invalid(node.nodeKey, ' 的 config.itemVar 不能含点或空格（当前 ' + itemVar + '）');

  let concurrency: number | null = null;
  if (config.concurrency !== undefined && config.concurrency !== null) {
    const value = Number(config.concurrency);
    if (!Number.isInteger(value) || value < 1 || value > 64) {
      throw invalid(node.nodeKey, ' 的 config.concurrency 必须是 1..64 的整数（当前 ' + String(config.concurrency) + '）');
    }
    concurrency = value;
  }

  let maxItems: number | null = null;
  if (config.maxItems !== undefined && config.maxItems !== null) {
    const value = Number(config.maxItems);
    if (!Number.isInteger(value) || value < 1) {
      throw invalid(node.nodeKey, ' 的 config.maxItems 必须是 >=1 的整数（当前 ' + String(config.maxItems) + '）');
    }
    maxItems = value;
  }

  let onItemError: BatchOnItemError = 'continue';
  if (config.onItemError !== undefined && config.onItemError !== null) {
    const text = String(config.onItemError).trim() as BatchOnItemError;
    if (!BATCH_ON_ITEM_ERRORS.includes(text)) {
      throw invalid(node.nodeKey, ' 的 config.onItemError 必须是 ' + BATCH_ON_ITEM_ERRORS.join(' / ') + '（当前 ' + text + '）');
    }
    onItemError = text;
  }

  const aggregate = normalizeBatchAggregate(config.aggregate, node.nodeKey);

  // C-C3：聚合结果必须有落点（数组/合并结果靠节点 outputs，summaryVar 靠 aggregate.var）
  if (aggregate.type === 'summaryVar') {
    const outputs = node.outputs ?? [];
    // summaryVar 的落点就是 run 变量：outputs 必须恰好声明该变量，否则聚合结果无处可写
    if (!(outputs.length === 1 && outputs[0] === aggregate.var)) {
      throw invalid(node.nodeKey, ' 的 aggregate.var=' + aggregate.var + ' 必须与 outputs 一致（outputs 只能声明 ' + aggregate.var + '）');
    }
  } else if (!(node.outputs ?? []).length) {
    throw invalid(node.nodeKey, ' 是批量容器，必须声明 outputs（聚合结果写入的变量名）');
  } else if ((node.outputs ?? []).length > 1) {
    throw invalid(node.nodeKey, ' 的聚合结果是单个值，outputs 只能声明 1 个变量（当前 ' + (node.outputs ?? []).join(', ') + '）');
  }

  return { sourceVar, itemVar, concurrency, onItemError, aggregate, maxItems };
}

/**
 * 读取并校验批量数据源（C-C2）
 * 缺失/非数组都在进入 executor 前拦截，避免「跑了一半才发现 source 读错」。
 */
export function resolveBatchItems(
  node: WorkflowNodeDef,
  config: BatchNodeConfig,
  scope: VariableScope,
  limitMaxItems: number | null,
): any[] {
  const lookup = readVariablePath(config.sourceVar, scope);
  if (!lookup.found) {
    throw WorkflowError.from(
      ENGINE_ERRORS.BATCH_SOURCE_INVALID,
      'BATCH_SOURCE_INVALID: node=' + node.nodeKey + ', var=' + config.sourceVar + '（' + (lookup.scope || 'vars') + ' 作用域中不存在）',
    );
  }
  if (!Array.isArray(lookup.value)) {
    throw WorkflowError.from(
      ENGINE_ERRORS.BATCH_SOURCE_INVALID,
      'BATCH_SOURCE_INVALID: node=' + node.nodeKey + ', var=' + config.sourceVar + '（实际类型 ' + typeof lookup.value + '，必须是数组）',
    );
  }
  const effectiveMax = config.maxItems ?? limitMaxItems;
  if (effectiveMax !== null && lookup.value.length > effectiveMax) {
    throw WorkflowError.from(
      ENGINE_ERRORS.BATCH_MAX_ITEMS_EXCEEDED,
      'BATCH_MAX_ITEMS_EXCEEDED: node=' + node.nodeKey + ', items=' + lookup.value.length + ', maxItems=' + effectiveMax,
    );
  }
  return lookup.value;
}

/** 单项失败占位（下标必须保留：数组长度不变，聚合下标与输入一一对应） */
export function batchFailureItem(
  index: number,
  nodeKey: string,
  error: { code?: number; errorCode?: string; message?: string },
): { _error: Record<string, any> } {
  return {
    _error: {
      iterationNo: index,
      nodeKey,
      code: error.code ?? null,
      errorCode: String(error.errorCode ?? 'NODE_FAILED'),
      message: String(error.message ?? '').slice(0, 300),
    },
  };
}

function isFailureItem(item: any): boolean {
  return Boolean(item && typeof item === 'object' && !Array.isArray(item) && item._error);
}

/**
 * 批量因致命错误中止时，把「已完成的项」原样保留，只把未启动项补成失败占位。
 *
 * 为什么需要：配额/供应商类错误会中止后续项，但已完成项已经花过钱，
 * 直接抛错会让调用方把整批都当失败（历史上 28 只成功被覆盖成 82 只全失败）。
 * 这里只负责补齐数组，是否把结果回传给调用方由执行器决定。
 */
export function padFatalBatchResults(
  results: any[],
  total: number,
  nodeKey: string,
  error: { code?: number; errorCode?: string; message?: string },
): any[] {
  for (let index = 0; index < total; index += 1) {
    if (results[index] === undefined) {
      results[index] = batchFailureItem(index, nodeKey, error);
    }
  }
  return results;
}

export interface BatchAggregateResult {
  /** 容器节点 output（array 按输入序；summaryVar 返回 { [var]: summary }） */
  value: any;
  /** 汇总统计（summaryVar 的变量值；其他模式也用于 trace/证据） */
  summary: { total: number; success: number; failed: number; failedIndexes: number[] };
  /** 直接写入 run 变量的值（仅 summaryVar 有） */
  summaryVar?: { name: string; value: any };
}

/**
 * 聚合（C-C3）
 *
 * results 必须按输入下标回填（执行器负责）；本函数只按 0..total-1 顺序读取，
 * 因此并发完成顺序不会影响 array 的最终顺序。
 */
export function aggregateBatchResults(
  config: BatchAggregateConfig,
  results: any[],
  total: number,
): BatchAggregateResult {
  const ordered = results.slice(0, total);
  const failedIndexes = ordered.map((item, index) => (isFailureItem(item) ? index : -1)).filter((index) => index >= 0);
  const summary = { total, success: total - failedIndexes.length, failed: failedIndexes.length, failedIndexes };

  if (config.type === 'array') {
    return { value: ordered, summary };
  }

  if (config.type === 'mergeByKey') {
    const key = String(config.key ?? '');
    const merged: Record<string, any> = {};
    const order: string[] = [];
    const unkeyed: any[] = [];
    for (const item of ordered) {
      if (isFailureItem(item)) continue;
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        unkeyed.push(item);
        continue;
      }
      const keyValue = item[key];
      if (keyValue === undefined || keyValue === null || String(keyValue).trim() === '') {
        unkeyed.push(item);
        continue;
      }
      const keyText = String(keyValue);
      if (!merged[keyText]) {
        merged[keyText] = {};
        order.push(keyText);
      }
      merged[keyText] = { ...merged[keyText], ...item };
    }
    const value = order.map((keyText) => merged[keyText]);
    return { value, summary };
  }

  // summaryVar：输出 { [var]: summary }，并告知引擎直接写入该变量
  const name = String(config.var ?? '');
  return {
    value: { [name]: summary },
    summary,
    summaryVar: { name, value: summary },
  };
}

/** 运行期并发：config.concurrency > definition.limits.maxConcurrency > 4，硬夹 1..64 */
export function resolveBatchConcurrency(config: BatchNodeConfig, limitMaxConcurrency: number | null): number {
  const raw = config.concurrency ?? limitMaxConcurrency ?? 4;
  return Math.max(1, Math.min(64, Math.floor(Number(raw) || 4)));
}
