import { RULE_HANDLER_CONFIG_KEYS } from './handlers/rule.handlers.js';
import {
  ENGINE_ERRORS,
  WORKFLOW_NODE_TYPES,
  WorkflowError,
  type WorkflowDefinition,
  type WorkflowNodeDef,
} from './types.js';

/**
 * 工作流定义期校验（E1 编辑器与引擎共用的唯一口径）
 *
 * 为什么单独抽这个文件：
 *   1) 引擎加载 definition 时要拒绝「配置写实现」，编辑器保存草稿时也必须拒绝同一批字段；
 *      两处各写一份白名单必然漂移，所以把 config 键白名单与禁用键集中在这里，引擎也改为引用本文件；
 *   2) 拆解 T11~T16 的引擎只管「跑起来」；单出边/成环/可达性这类图结构约束由本文件补齐，
 *      保存前即拦住，避免环跑到 max_steps=20 才报错。
 */

/**
 * 配置里禁止出现的「实现类」字段：规则/校验节点只能声明参数，不能写表达式/脚本/模板。
 * 这是 P0 的安全底线（配置只能选 handler_key），定义期即拒绝，不产生 run。
 */
export const FORBIDDEN_NODE_CONFIG_KEYS = [
  'expression', 'expr', 'code', 'script', 'eval', 'template', 'snippet', 'function', 'fn', 'body', 'python', 'sql',
];

/** 各节点类型允许的 config 顶层键（rule 走 handler 维度白名单，见 RULE_HANDLER_CONFIG_KEYS） */
export const NODE_CONFIG_KEYS: Record<string, readonly string[]> = {
  start: [],
  end: [],
  llm: ['modeId', 'modelId', 'temperature', 'maxTokens', 'systemPrompt', 'input'],
  tool: ['params'],
  validate: ['requiredKeys', 'enums', 'expectArrayKey'],
};

function allowedText(allowed: readonly string[] | undefined): string {
  return allowed && allowed.length ? allowed.join(', ') : '无';
}

/** 校验单个节点 config 的键白名单（含禁用实现类字段） */
export function assertNodeConfigAllowed(node: WorkflowNodeDef): void {
  const config = node.config;
  if (config === undefined || config === null) return;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + node.nodeKey + ' 的 config 必须是对象');
  }
  for (const key of Object.keys(config as Record<string, unknown>)) {
    if (FORBIDDEN_NODE_CONFIG_KEYS.includes(key.toLowerCase())) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 config 含禁用字段 [' + key + ']：配置只能选 handler_key + 白名单参数，不能写表达式/脚本/模板实现',
      );
    }
    if (node.nodeType === 'rule') {
      const ruleAllowed = RULE_HANDLER_CONFIG_KEYS[String(node.handlerKey ?? '').trim()];
      if (ruleAllowed && !ruleAllowed.includes(key)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + node.nodeKey + ' 的 config 字段 [' + key + '] 未在 handler ' + String(node.handlerKey) +
            ' 的白名单内（允许: ' + allowedText(ruleAllowed) + '）',
        );
      }
      continue;
    }
    const allowed = NODE_CONFIG_KEYS[node.nodeType];
    if (allowed && !allowed.includes(key)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (' + node.nodeType + ') 的 config 字段 [' + key + '] 不在白名单内（允许: ' + allowedText(allowed) + '）',
      );
    }
  }
}

/** 校验并规范化 definition：类型闭集、node_key 唯一、edges 指向已存在节点、config 键白名单 */
export function normalizeDefinition(raw: unknown): WorkflowDefinition {
  const source = (raw ?? {}) as any;
  const nodes: WorkflowNodeDef[] = Array.isArray(source.nodes) ? source.nodes : [];
  const edges: Array<{ from: string; to: string }> = Array.isArray(source.edges)
    ? source.edges.map((edge: any) => ({ from: String(edge?.from ?? ''), to: String(edge?.to ?? '') }))
    : [];
  if (!nodes.length) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '工作流定义缺少 nodes');
  }

  const seen = new Set<string>();
  const normalizedNodes = nodes.map((node) => {
    const nodeKey = String(node.nodeKey ?? '').trim();
    if (!nodeKey) throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '存在 nodeKey 为空的节点');
    if (seen.has(nodeKey)) throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'nodeKey 重复: ' + nodeKey);
    seen.add(nodeKey);

    const nodeType = String(node.nodeType ?? '').trim();
    if (!(WORKFLOW_NODE_TYPES as readonly string[]).includes(nodeType)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.UNKNOWN_NODE_TYPE,
        '未知节点类型 ' + nodeType + ' (node=' + nodeKey + ')；P0 仅支持 ' + WORKFLOW_NODE_TYPES.join(' / '),
      );
    }
    const normalizedNode = { ...node, nodeKey, nodeType };
    // 定义期拒绝「配置写实现」：非法 config 键不产生 run
    assertNodeConfigAllowed(normalizedNode);
    return normalizedNode;
  });

  for (const edge of edges) {
    if (!seen.has(edge.from) || !seen.has(edge.to)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'edges 指向不存在的节点: ' + edge.from + ' -> ' + edge.to,
      );
    }
  }
  return { nodes: normalizedNodes, edges };
}

/**
 * 图结构约束（编辑器保存草稿前必过，引擎执行时同样成立）：
 *   1) 有且仅有一个 start、一个 end；
 *   2) start 无入边、end 无出边；
 *   3) 每个节点最多一条出边（P0 顺序执行器只认单出边，多出边等于静默丢弃分支）；
 *   4) 边不重复；
 *   5) 从 start 可达全部节点（孤立节点不会被任何路径执行）；
 *   6) 无环（否则只能在 max_steps 处被截断，错误现场离真正原因太远）。
 */
export function validateGraphShape(def: WorkflowDefinition): void {
  const startNodes = def.nodes.filter((n) => n.nodeType === 'start');
  const endNodes = def.nodes.filter((n) => n.nodeType === 'end');
  if (startNodes.length !== 1) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '必须且只能有 1 个 start 节点（实际 ' + startNodes.length + ' 个）');
  }
  if (endNodes.length !== 1) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '必须且只能有 1 个 end 节点（实际 ' + endNodes.length + ' 个）');
  }

  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  const seenEdge = new Set<string>();
  for (const edge of def.edges) {
    const sig = edge.from + '->' + edge.to;
    if (seenEdge.has(sig)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '重复的边: ' + edge.from + ' -> ' + edge.to);
    }
    seenEdge.add(sig);
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);
  }

  const startKey = startNodes[0].nodeKey;
  const endKey = endNodes[0].nodeKey;
  if (incoming.get(startKey)?.length) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'start 节点不能有入边: ' + startKey);
  }
  if (outgoing.get(endKey)?.length) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'end 节点不能有出边: ' + endKey);
  }
  for (const node of def.nodes) {
    const targets = outgoing.get(node.nodeKey) ?? [];
    if (targets.length > 1) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 有 ' + targets.length + ' 条出边 (' + targets.join(', ') + ')；P0 顺序执行器只允许单出边',
      );
    }
    if (node.nodeType !== 'end' && targets.length === 0) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (' + node.nodeType + ') 没有出边，执行会在此中断',
      );
    }
  }

  // 环检测：三色 DFS，把环路径直接写进报错，便于定位
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (nodeKey: string) => {
    if (visited.has(nodeKey)) return;
    if (visiting.has(nodeKey)) {
      const startIdx = stack.indexOf(nodeKey);
      const cycle = [...stack.slice(startIdx >= 0 ? startIdx : 0), nodeKey].join(' -> ');
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '检测到环: ' + cycle);
    }
    visiting.add(nodeKey);
    stack.push(nodeKey);
    for (const next of outgoing.get(nodeKey) ?? []) visit(next);
    stack.pop();
    visiting.delete(nodeKey);
    visited.add(nodeKey);
  };
  visit(startKey);

  const unreachable = def.nodes.filter((n) => !visited.has(n.nodeKey)).map((n) => n.nodeKey);
  if (unreachable.length) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '存在从 start 不可达的节点: ' + unreachable.join(', '),
    );
  }
}

/** 保存草稿的完整定义校验：规范化 + 图结构约束 */
export function assertDefinitionForSave(raw: unknown): WorkflowDefinition {
  const def = normalizeDefinition(raw);
  validateGraphShape(def);
  return def;
}
