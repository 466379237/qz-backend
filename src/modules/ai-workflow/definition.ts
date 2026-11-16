import { RULE_HANDLER_CONFIG_KEYS } from './handlers/rule.handlers.js';
import { WRITE_HANDLER_CONFIG_KEYS } from './writeCatalog.js';
import { BRANCH_NODE_CONFIG_KEYS, getBranchConditionHandler, validateBranchConditionArgs } from './handlers/branch.handlers.js';
import { BATCH_NODE_CONFIG_KEYS, normalizeBatchConfig } from './batch.js';
import {
  ENGINE_ERRORS,
  WORKFLOW_NODE_TYPES,
  WorkflowError,
  type NodeOnErrorPolicy,
  type WorkflowDefinition,
  type WorkflowEdgeDef,
  type WorkflowLimits,
  type WorkflowNodeDef,
} from './types.js';

/**
 * 定义契约版本：1 = P0 原始形态（无 v2 字段），2 = 本批（C-A）补全默认值后的形态。
 * 老定义（schemaVersion 为空/1）读入后一律按 v2 补默认值，但补出来的是「继承/空值」，
 * 引擎不消费这些字段，因此执行行为与 P0 完全一致。
 */
export const DEFINITION_SCHEMA_VERSION = 2;

/** v2 节点字段默认值（纯加法；改这里等于改语义，需先改测试） */
const NODE_V2_DEFAULTS = {
  outputs: [] as string[],
  inputs: {} as Record<string, string>,
  onError: 'inherit' as NodeOnErrorPolicy,
  maxAttempts: null as number | null,
  fallbackOutput: null as any,
  writeEffect: false,
  parentBatchKey: null as string | null,
  rewindTo: null as string | null,
  maxRewindAttempts: null as number | null,
};

/** v2 limits 默认值：全部 null = 继承全局 sys_configs */
const EMPTY_LIMITS: WorkflowLimits = {
  maxLlmCalls: null,
  maxSteps: null,
  maxCostYuan: null,
  maxConcurrency: null,
  batchMaxItems: null,
};

const NODE_ON_ERROR_POLICIES: readonly NodeOnErrorPolicy[] = ['inherit', 'fail', 'skip', 'continue', 'fallback'];

/** v2 limits 的键白名单 + 是否允许小数（成本允许小数，其余整数） */
const LIMIT_KEYS: ReadonlyArray<{ key: keyof WorkflowLimits; integer: boolean }> = [
  { key: 'maxLlmCalls', integer: true },
  { key: 'maxSteps', integer: true },
  { key: 'maxCostYuan', integer: false },
  { key: 'maxConcurrency', integer: true },
  { key: 'batchMaxItems', integer: true },
];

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
  // C-F：llm 可通过 promptAssetKey 引用提示词资产（promptAssetVersionId 可选钉版本，promptTarget 指定注入位置）
  llm: [
    'modeId', 'modelId', 'modeFromInput', 'modelFromInput', 'modeFromItem', 'modelFromItem', 'directModel', 'systemPromptFromInput',
    'temperature', 'maxTokens', 'systemPrompt', 'input',
    // M2 热点风向：逐股分析需要与 legacy 一致地跳过快照富化、且不挂模式技能
    'skipSnapshotEnrich', 'skillIds',
    'promptAssetKey', 'promptAssetVersionId', 'promptTarget',
  ],
  tool: ['params', 'toolKeyFrom', 'paramsFrom'],
  validate: ['requiredKeys', 'enums', 'expectArrayKey'],
  // C-B：branch 的条件参数登记在边条件 handler 上（当前全部无条件），节点 config 只允许空对象
  branch: BRANCH_NODE_CONFIG_KEYS,
  // C-C：批量容器配置（sourceVar / itemVar / concurrency / onItemError / aggregate / maxItems）
  batch: BATCH_NODE_CONFIG_KEYS,
  // C-F：人工确认闸门配置
  approval: ['approverUserIds', 'approverRoles', 'timeoutSeconds', 'onTimeout', 'prompt', 'summarySource', 'allowSelfApprove'],
  // 子工作流调用：静态 key 或从变量取值，input 支持字面量 / { path } 映射
  workflow: ['workflowKey', 'workflowKeyFrom', 'input', 'passThrough', 'versionId', 'shadowMode'],
};

/** approval 节点的确认人角色范围（与 users.role 取值一致） */
export const APPROVAL_APPROVER_ROLES = ['SUPER_ADMIN', 'ADMIN'] as const;
/** 超时策略：reject=按拒绝结束 run；continue=超时后继续执行 */
export const APPROVAL_ON_TIMEOUT_POLICIES = ['reject', 'continue'] as const;
export const APPROVAL_SUMMARY_SOURCES = ['upstream', 'would_write'] as const;
export const APPROVAL_DEFAULT_TIMEOUT_SECONDS = 3600;
export const APPROVAL_MAX_TIMEOUT_SECONDS = 604800;
/** llm 节点提示词注入位置 */
export const PROMPT_TARGETS = ['input', 'system_prompt'] as const;
export type PromptTarget = (typeof PROMPT_TARGETS)[number];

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
      const handlerKey = String(node.handlerKey ?? '').trim();
      // 写节点与普通 rule 节点用各自的 config 白名单；写节点的键只能来自静态契约目录
      const allowedKeys = node.writeEffect === true
        ? WRITE_HANDLER_CONFIG_KEYS[handlerKey]
        : RULE_HANDLER_CONFIG_KEYS[handlerKey];
      if (allowedKeys && !allowedKeys.includes(key)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + node.nodeKey + ' 的 config 字段 [' + key + '] 未在 handler ' + String(node.handlerKey) +
            ' 的白名单内（允许: ' + allowedText(allowedKeys) + '）',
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

/**
 * approval 节点配置的规范化 + 定义期校验（纯函数，不碰 DB）
 *
 * 权限口径（见 approval.service 的判定）：确认人必须命中 approverUserIds 或 approverRoles，
 * 且不能是 run 触发人（发起人一律不能自批，超管也不例外）。
 */
export interface ApprovalNodeConfig {
  approverUserIds: number[];
  approverRoles: string[];
  timeoutSeconds: number;
  onTimeout: 'reject' | 'continue';
  prompt: string | null;
  summarySource: string;
  /** 仅用于「本人确认本人操作」：为 true 时允许发起人自己确认，且不得再声明审批人范围 */
  allowSelfApprove: boolean;
}

export function normalizeApprovalConfig(node: WorkflowNodeDef): ApprovalNodeConfig {
  const config = (node.config ?? {}) as Record<string, any>;
  const nodeKey = node.nodeKey;

  const approverUserIds: number[] = [];
  const rawIds = config.approverUserIds;
  if (rawIds !== undefined && rawIds !== null) {
    const list = Array.isArray(rawIds) ? rawIds : [rawIds];
    for (const item of list) {
      const id = Number(item);
      if (!Number.isInteger(id) || id <= 0) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + nodeKey + ' 的 approverUserIds 必须是正整数数组（当前含 ' + String(item) + '）',
        );
      }
      if (!approverUserIds.includes(id)) approverUserIds.push(id);
    }
  }

  const approverRoles: string[] = [];
  const rawRoles = config.approverRoles;
  if (rawRoles !== undefined && rawRoles !== null) {
    const list = Array.isArray(rawRoles) ? rawRoles : [rawRoles];
    for (const item of list) {
      const role = String(item ?? '').trim();
      if (!role) continue;
      if (!(APPROVAL_APPROVER_ROLES as readonly string[]).includes(role)) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + nodeKey + ' 的 approverRoles 含未知角色 [' + role + ']（允许: ' + APPROVAL_APPROVER_ROLES.join(' / ') + '）',
        );
      }
      if (!approverRoles.includes(role)) approverRoles.push(role);
    }
  }

  const allowSelfApprove = config.allowSelfApprove === true || String(config.allowSelfApprove ?? '').trim().toLowerCase() === 'true';
  // 本人确认语义与审批人范围互斥：避免把「用户确认」误配成「可绕过审批」
  if (allowSelfApprove && (approverUserIds.length || approverRoles.length)) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '节点 ' + nodeKey + ' 开启 allowSelfApprove 时不能再声明 approverUserIds / approverRoles',
    );
  }

  if (!allowSelfApprove && !approverUserIds.length && !approverRoles.length) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '节点 ' + nodeKey + ' (approval) 必须声明确认人范围：approverUserIds 或 approverRoles 至少一项',
    );
  }

  let timeoutSeconds = APPROVAL_DEFAULT_TIMEOUT_SECONDS;
  if (config.timeoutSeconds !== undefined && config.timeoutSeconds !== null) {
    const value = Number(config.timeoutSeconds);
    if (!Number.isInteger(value) || value < 1 || value > APPROVAL_MAX_TIMEOUT_SECONDS) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + nodeKey + ' 的 timeoutSeconds 必须是 1..' + APPROVAL_MAX_TIMEOUT_SECONDS + ' 的整数',
      );
    }
    timeoutSeconds = value;
  }

  let onTimeout: 'reject' | 'continue' = 'reject';
  if (config.onTimeout !== undefined && config.onTimeout !== null && String(config.onTimeout).trim()) {
    const text = String(config.onTimeout).trim();
    if (!(APPROVAL_ON_TIMEOUT_POLICIES as readonly string[]).includes(text)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + nodeKey + ' 的 onTimeout 必须是 ' + APPROVAL_ON_TIMEOUT_POLICIES.join(' / ') + '（当前 ' + text + '）',
      );
    }
    onTimeout = text as 'reject' | 'continue';
  }

  let prompt: string | null = null;
  if (config.prompt !== undefined && config.prompt !== null) {
    if (typeof config.prompt !== 'string') {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 prompt 必须是字符串');
    }
    const text = config.prompt.trim();
    if (text.length > 500) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 prompt 不能超过 500 字');
    }
    prompt = text || null;
  }

  let summarySource = 'upstream';
  if (config.summarySource !== undefined && config.summarySource !== null && String(config.summarySource).trim()) {
    const text = String(config.summarySource).trim();
    const isPath = /^(vars|input|resolved)\.[A-Za-z0-9_.]+$/.test(text);
    if (!(APPROVAL_SUMMARY_SOURCES as readonly string[]).includes(text) && !isPath) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + nodeKey + ' 的 summarySource 只能是 ' + APPROVAL_SUMMARY_SOURCES.join(' / ') + ' 或 vars./input./resolved. 变量路径',
      );
    }
    summarySource = text;
  }

  return { approverUserIds, approverRoles, timeoutSeconds, onTimeout, prompt, summarySource, allowSelfApprove };
}

/** llm 节点 promptAssetKey 的规范化 + 定义期校验（内容是否存在在运行期查库） */
export interface LlmPromptAssetConfig {
  assetKey: string;
  versionId: number | null;
  target: PromptTarget;
}

export function normalizeLlmPromptConfig(node: WorkflowNodeDef): LlmPromptAssetConfig | null {
  const config = (node.config ?? {}) as Record<string, any>;
  const nodeKey = node.nodeKey;
  if (config.promptAssetKey === undefined || config.promptAssetKey === null || !String(config.promptAssetKey).trim()) {
    return null;
  }
  const assetKey = String(config.promptAssetKey).trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(assetKey)) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '节点 ' + nodeKey + ' 的 promptAssetKey 只能包含字母/数字/下划线/点/短横，长度 1..64',
    );
  }
  if (config.input !== undefined && config.input !== null) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '节点 ' + nodeKey + ' 同时配置了 promptAssetKey 与 input：请二选一（资产内容会作为用户输入）',
    );
  }

  let versionId: number | null = null;
  if (config.promptAssetVersionId !== undefined && config.promptAssetVersionId !== null) {
    const value = Number(config.promptAssetVersionId);
    if (!Number.isInteger(value) || value <= 0) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 promptAssetVersionId 必须是正整数');
    }
    versionId = value;
  }

  let target: PromptTarget = 'input';
  if (config.promptTarget !== undefined && config.promptTarget !== null && String(config.promptTarget).trim()) {
    const text = String(config.promptTarget).trim();
    if (!(PROMPT_TARGETS as readonly string[]).includes(text)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + nodeKey + ' 的 promptTarget 必须是 ' + PROMPT_TARGETS.join(' / ') + '（当前 ' + text + '）',
      );
    }
    target = text as PromptTarget;
  }
  if (target === 'system_prompt' && config.systemPrompt !== undefined && config.systemPrompt !== null) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '节点 ' + nodeKey + ' 的 promptTarget=system_prompt 时不能再配置 systemPrompt（二选一）',
    );
  }
  return { assetKey, versionId, target };
}

/** 节点语义校验（定义期，纯函数）：approval 必须可解析出确认人范围，llm 资产引用不得自相矛盾 */
export function assertNodeSemantics(node: WorkflowNodeDef): void {
  if (node.nodeType === 'approval') {
    normalizeApprovalConfig(node);
    return;
  }
  if (node.nodeType === 'llm') {
    normalizeLlmPromptConfig(node);
    return;
  }
  if (node.nodeType === 'workflow') {
    const config = (node.config ?? {}) as Record<string, any>;
    const staticKey = String(config.workflowKey ?? '').trim();
    const keyFrom = String(config.workflowKeyFrom ?? '').trim();
    if (!staticKey && !keyFrom) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (workflow) 必须配置 workflowKey 或 workflowKeyFrom',
      );
    }
    if (staticKey && !/^[a-z][a-z0-9_]{2,63}$/.test(staticKey)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 workflowKey 只能是小写字母开头、含数字/下划线的 3..64 位字符串',
      );
    }
    if (keyFrom && !/^(vars|input|prevOutput)\.[A-Za-z0-9_.]+$/.test(keyFrom)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 workflowKeyFrom 只能是 vars./input./prevOutput. 变量路径',
      );
    }
    if (config.input !== undefined && config.input !== null && (typeof config.input !== 'object' || Array.isArray(config.input))) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 input 必须是对象',
      );
    }
  }
}

/** v2 节点字段名（规范化时补默认值；剥离时整体移除） */
const NODE_V2_KEYS = ['outputs', 'inputs', 'onError', 'maxAttempts', 'fallbackOutput', 'writeEffect', 'parentBatchKey', 'rewindTo', 'maxRewindAttempts'] as const;
/** v2 边字段名（同上） */
const EDGE_V2_KEYS = ['edgeKey', 'label', 'priority', 'conditionKey', 'conditionArgs', 'isDefault'] as const;

/** 去掉对象上的指定键（用于「剥回 P0 形态」证据工具） */
function omitKeys<T extends Record<string, any>>(source: T, keys: readonly string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of Object.keys(source)) {
    if (!keys.includes(key)) out[key] = source[key];
  }
  return out;
}

/** 规范化 outputs：只接受非空字符串数组，去空去重；缺省空数组 */
function normalizeOutputs(raw: unknown, nodeKey: string): string[] {
  if (raw === undefined || raw === null) return [...NODE_V2_DEFAULTS.outputs];
  if (!Array.isArray(raw)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 outputs 必须是字符串数组');
  }
  const result: string[] = [];
  for (const item of raw) {
    const name = String(item ?? '').trim();
    if (!name) continue;
    if (!result.includes(name)) result.push(name);
  }
  return result;
}

/** 规范化 inputs：别名 -> 变量路径，值必须是非空字符串；缺省空对象 */
function normalizeInputs(raw: unknown, nodeKey: string): Record<string, string> {
  if (raw === undefined || raw === null) return { ...NODE_V2_DEFAULTS.inputs };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 inputs 必须是对象');
  }
  const result: Record<string, string> = {};
  for (const [alias, path] of Object.entries(raw as Record<string, unknown>)) {
    const aliasName = String(alias ?? '').trim();
    if (!aliasName) continue;
    const pathText = String(path ?? '').trim();
    if (!pathText) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 inputs[' + aliasName + '] 不能为空');
    }
    result[aliasName] = pathText;
  }
  return result;
}

/** 规范化可空正整数：null/缺省保留 null，其余必须是 >= min 的整数 */
function normalizeOptionalPositiveInt(raw: unknown, label: string, min: number): number | null {
  if (raw === undefined || raw === null) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, label + ' 必须是 >= ' + min + ' 的整数（当前 ' + String(raw) + '）');
  }
  return value;
}

/** 规范化流程级配额：未知键拒绝，null 表示继承全局 */
function normalizeLimits(raw: unknown): WorkflowLimits {
  const result: WorkflowLimits = { ...EMPTY_LIMITS };
  if (raw === undefined || raw === null) return result;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'definition.limits 必须是对象');
  }
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!LIMIT_KEYS.some((item) => item.key === key)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'definition.limits 含未知字段: ' + key);
    }
  }
  for (const item of LIMIT_KEYS) {
    const value = source[item.key];
    if (value === undefined || value === null) continue;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || (item.integer && !Number.isInteger(num))) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'definition.limits.' + item.key + ' 必须是' + (item.integer ? '非负整数' : '非负数') + '（当前 ' + String(value) + '）',
      );
    }
    result[item.key] = num;
  }
  return result;
}

/** 规范化边：from/to 原样（保持 P0 的严格口径），v2 字段补默认值 */
function normalizeEdge(raw: any, index: number, seenEdgeKeys: Set<string>): WorkflowEdgeDef {
  const from = String(raw?.from ?? '');
  const to = String(raw?.to ?? '');
  const edgeKeyProvided = raw?.edgeKey === undefined || raw?.edgeKey === null ? '' : String(raw.edgeKey).trim();
  const edgeKey = edgeKeyProvided || from + '->' + to;
  if (seenEdgeKeys.has(edgeKey)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, 'edgeKey 重复: ' + edgeKey);
  }
  seenEdgeKeys.add(edgeKey);

  const priority = normalizeOptionalPositiveInt(raw?.priority, '边 ' + edgeKey + ' 的 priority', 0);
  const label = raw?.label === undefined || raw?.label === null ? '' : String(raw.label);
  let conditionKey: string | null = null;
  if (raw?.conditionKey !== undefined && raw?.conditionKey !== null && String(raw.conditionKey).trim()) {
    conditionKey = String(raw.conditionKey).trim();
  }
  const isDefault = raw?.isDefault === undefined || raw?.isDefault === null ? false : Boolean(raw.isDefault);

  // C-B1：边的条件参数只允许对象（具体键的白名单在 branch 节点校验里按 handler 办）
  let conditionArgs: Record<string, any> | null = null;
  if (raw?.conditionArgs !== undefined && raw?.conditionArgs !== null) {
    if (typeof raw.conditionArgs !== 'object' || Array.isArray(raw.conditionArgs)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '边 ' + edgeKey + ' 的 conditionArgs 必须是对象',
      );
    }
    conditionArgs = raw.conditionArgs as Record<string, any>;
  }

  const normalized: WorkflowEdgeDef = {
    ...raw,
    from,
    to,
    edgeKey,
    // 声明顺序兜底：同源多出边时按声明先后判断，避免缺省 priority 全部为 0 无法排序
    priority: priority === null ? index : priority,
    label,
    conditionKey,
    isDefault,
  };
  // 缺省不写该键（而不是写 undefined），保证老定义 normalize 后 hash 逐字节不变
  if (conditionArgs) normalized.conditionArgs = conditionArgs;
  else delete (normalized as Record<string, any>).conditionArgs;
  return normalized;
}

/** 规范化节点的 v2 字段（纯加法：缺省即老行为） */
function normalizeNodeV2(raw: any, nodeKey: string): Record<string, any> {
  let onError: NodeOnErrorPolicy = NODE_V2_DEFAULTS.onError;
  if (raw?.onError !== undefined && raw?.onError !== null && String(raw.onError).trim()) {
    const text = String(raw.onError).trim() as NodeOnErrorPolicy;
    if (!NODE_ON_ERROR_POLICIES.includes(text)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + nodeKey + ' 的 onError 必须是 ' + NODE_ON_ERROR_POLICIES.join(' / ') + '（当前 ' + text + '）',
      );
    }
    onError = text;
  }

  let writeEffect = NODE_V2_DEFAULTS.writeEffect;
  if (raw?.writeEffect !== undefined && raw?.writeEffect !== null) {
    if (typeof raw.writeEffect !== 'boolean') {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + nodeKey + ' 的 writeEffect 必须是布尔值');
    }
    writeEffect = raw.writeEffect;
  }

  let parentBatchKey: string | null = null;
  if (raw?.parentBatchKey !== undefined && raw?.parentBatchKey !== null && String(raw.parentBatchKey).trim()) {
    parentBatchKey = String(raw.parentBatchKey).trim();
  }

  let rewindTo: string | null = null;
  if (raw?.rewindTo !== undefined && raw?.rewindTo !== null && String(raw.rewindTo).trim()) {
    rewindTo = String(raw.rewindTo).trim();
  }

  return {
    ...raw,
    nodeKey,
    outputs: normalizeOutputs(raw?.outputs, nodeKey),
    inputs: normalizeInputs(raw?.inputs, nodeKey),
    onError,
    maxAttempts: normalizeOptionalPositiveInt(raw?.maxAttempts, '节点 ' + nodeKey + ' 的 maxAttempts', 1),
    fallbackOutput: raw?.fallbackOutput === undefined ? NODE_V2_DEFAULTS.fallbackOutput : raw.fallbackOutput,
    writeEffect,
    parentBatchKey,
    rewindTo,
    maxRewindAttempts: normalizeOptionalPositiveInt(raw?.maxRewindAttempts, '节点 ' + nodeKey + ' 的 maxRewindAttempts', 1),
  };
}

/**
 * 校验并规范化 definition：类型闭集、node_key 唯一、edges 指向已存在节点、config 键白名单，
 * 并为 v2 字段补默认值（纯加法，不改变任何既有执行语义）。
 *
 * 兼容性契约：
 *   - 老定义（无 schemaVersion / 无 v2 字段）读入后得到 schemaVersion=2 + 默认值；
 *   - 默认值全部是「继承 / 空值」：onError='inherit'、limits 全 null、edge 的 isDefault=false、
 *     node 的 writeEffect=false，引擎当前不消费，因此执行路径与 P0 完全一致；
 *   - 用 stripDefinitionV2Defaults() 剥回 P0 形态后必须与原文逐字段相等（单测断言）。
 */
export function normalizeDefinition(raw: unknown): WorkflowDefinition {
  const source = (raw ?? {}) as any;
  const nodes: WorkflowNodeDef[] = Array.isArray(source.nodes) ? source.nodes : [];
  const rawEdges: any[] = Array.isArray(source.edges) ? source.edges : [];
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
        '未知节点类型 ' + nodeType + ' (node=' + nodeKey + ')；仅支持 ' + WORKFLOW_NODE_TYPES.join(' / '),
      );
    }
    const normalizedNode = normalizeNodeV2(node, nodeKey);
    normalizedNode.nodeType = nodeType;
    // 定义期拒绝「配置写实现」：非法 config 键不产生 run
    assertNodeConfigAllowed(normalizedNode as WorkflowNodeDef);
    // C-F：approval 必须可解析出确认人范围；llm 资产引用不得自相矛盾
    assertNodeSemantics(normalizedNode as WorkflowNodeDef);
    return normalizedNode as WorkflowNodeDef;
  });

  // 端点校验先于边字段规范化：与 P0 的报错优先级保持一致
  for (const edge of rawEdges) {
    const from = String(edge?.from ?? '');
    const to = String(edge?.to ?? '');
    if (!seen.has(from) || !seen.has(to)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'edges 指向不存在的节点: ' + from + ' -> ' + to,
      );
    }
  }

  const seenEdgeKeys = new Set<string>();
  const normalizedEdges = rawEdges.map((edge, index) => normalizeEdge(edge, index, seenEdgeKeys));

  return {
    nodes: normalizedNodes,
    edges: normalizedEdges,
    schemaVersion: DEFINITION_SCHEMA_VERSION,
    limits: normalizeLimits(source.limits),
  };
}

/**
 * 把规范化后的定义剥回 P0 形态（去掉所有 v2 字段与 schemaVersion/limits）。
 * 用途：证明「v2 规范化是纯加法」——老定义 → normalize → strip 后必须与原文逐字段相等。
 */
export function stripDefinitionV2Defaults(def: WorkflowDefinition): { nodes: Record<string, any>[]; edges: Record<string, any>[] } {
  return {
    nodes: (def.nodes ?? []).map((node) => omitKeys(node as Record<string, any>, NODE_V2_KEYS)),
    edges: (def.edges ?? []).map((edge) => omitKeys(edge as Record<string, any>, EDGE_V2_KEYS)),
  };
}

/** 解析后的流程级配额：未被 definition 覆盖的键取调用方传入的全局值 */
export interface ResolvedWorkflowLimits {
  maxLlmCalls: number | null;
  maxSteps: number | null;
  maxCostYuan: number | null;
  maxConcurrency: number | null;
  batchMaxItems: number | null;
}

/**
 * 合并 definition.limits 与全局 sys_configs。
 * 本批（C-A）只提供函数，引擎尚未接入（C-D 才接），因此当前执行行为不变。
 */
export function resolveLimits(
  def: WorkflowDefinition | null | undefined,
  globalFallback: Partial<ResolvedWorkflowLimits> = {},
): ResolvedWorkflowLimits {
  const fromDef = def?.limits ?? {};
  const pick = (key: keyof ResolvedWorkflowLimits): number | null => {
    const local = fromDef[key as keyof WorkflowLimits];
    if (typeof local === 'number') return local;
    const global = globalFallback[key];
    return typeof global === 'number' ? global : null;
  };
  return {
    maxLlmCalls: pick('maxLlmCalls'),
    maxSteps: pick('maxSteps'),
    maxCostYuan: pick('maxCostYuan'),
    maxConcurrency: pick('maxConcurrency'),
    batchMaxItems: pick('batchMaxItems'),
  };
}

/**
 * branch 节点的边约束（唯一允许同源多出边的节点类型）
 *
 * 为什么要这么严：branch 的执行语义是「按 priority 升序求值、第一条命中即短路、都没命中走 default」，
 * 少任何一条约束都会退化成「随机走一条」：
 *   - 少于 2 条出边 → 分支没有意义，说明用户其实想要顺序节点；
 *   - default 不是恰好 1 条 → 条件全不命中时无路可走，run 会在中途断掉；
 *   - 非默认边没有 conditionKey / handler 未注册 → 存得进但跑不动（定义期就拒绝）；
 *   - 没有 label → trace 里只有 nodeKey，运营无法定位是哪条分支；
 *   - priority 重复 → 求值顺序不确定，同一输入可能走不同分支。
 */
function assertBranchShape(node: WorkflowNodeDef, edges: WorkflowEdgeDef[]): void {
  if (edges.length < 2) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'branch 节点 ' + node.nodeKey + ' 至少需要 2 条出边（实际 ' + edges.length + ' 条）',
    );
  }

  const defaultEdges = edges.filter((edge) => edge.isDefault === true);
  if (defaultEdges.length !== 1) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      'branch 节点 ' + node.nodeKey + ' 必须恰有 1 条 isDefault=true 的出边（实际 ' + defaultEdges.length + ' 条）',
    );
  }

  const seenPriority = new Set<number>();
  for (const edge of edges) {
    const edgeKey = edge.edgeKey || edge.from + '->' + edge.to;
    const priority = Number(edge.priority ?? 0);
    if (seenPriority.has(priority)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'branch 节点 ' + node.nodeKey + ' 的出边 priority 必须唯一（' + priority + ' 重复，边 ' + edgeKey + '）',
      );
    }
    seenPriority.add(priority);

    const conditionKey = String(edge.conditionKey ?? '').trim();
    if (edge.isDefault) {
      if (conditionKey) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          'branch 节点 ' + node.nodeKey + ' 的默认边 ' + edgeKey + ' 不能配置 conditionKey',
        );
      }
      if (edge.conditionArgs && Object.keys(edge.conditionArgs).length) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          'branch 节点 ' + node.nodeKey + ' 的默认边 ' + edgeKey + ' 不能配置 conditionArgs（默认边无条件执行）',
        );
      }
      continue;
    }
    if (!conditionKey) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'branch 节点 ' + node.nodeKey + ' 的分支边 ' + edgeKey + ' 缺少 conditionKey（非默认边必须指定边条件 handler）',
      );
    }
    if (!getBranchConditionHandler(conditionKey)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'branch 节点 ' + node.nodeKey + ' 的分支边 ' + edgeKey + ' 的 conditionKey 未注册: ' + conditionKey,
      );
    }
    if (!String(edge.label ?? '').trim()) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        'branch 节点 ' + node.nodeKey + ' 的分支边 ' + edgeKey + ' 缺少 label（画布与 trace 需要它定位分支）',
      );
    }
    // C-B1：条件参数只允许 handler 声明的白名单键（source/value/values），不接受表达式
    validateBranchConditionArgs(node, edge);
  }
}

/**
 * 批量容器的解析结果（C-C1）
 *
 * 容器 = batch 节点 + 所有 parentBatchKey 指向它的节点 + 容器内部边。
 * 保存期与运行期共用同一份解析，避免「校验认为的入口」和「执行器实际入口」漂移。
 */
export interface BatchContainerInfo {
  batchKey: string;
  memberKeys: string[];
  memberSet: Set<string>;
  entryKey: string;
  exitKey: string;
}

/** 解析容器入口/出口（默认定义已通过 validateBatchContainers；运行期再兜一道） */
export function resolveBatchContainer(batchKey: string, def: WorkflowDefinition): BatchContainerInfo {
  const batchNode = def.nodes.find((node) => node.nodeKey === batchKey && node.nodeType === 'batch');
  if (!batchNode) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '批量容器节点不存在: ' + batchKey);
  }
  const members = def.nodes.filter((node) => node.parentBatchKey === batchKey);
  const memberSet = new Set(members.map((node) => node.nodeKey));
  const entry = def.edges.find((edge) => edge.from === batchKey && memberSet.has(edge.to));
  const exitNode = members.find((node) => def.edges.some((edge) => edge.from === node.nodeKey && !memberSet.has(edge.to)));
  if (!members.length || !entry || !exitNode) {
    throw WorkflowError.from(
      ENGINE_ERRORS.INVALID_DEFINITION,
      '批量容器 ' + batchKey + ' 结构非法（成员 ' + members.length + ' / 入口 ' + (entry?.to ?? '无') + ' / 出口 ' + (exitNode?.nodeKey ?? '无') + '）',
    );
  }
  return {
    batchKey,
    memberKeys: members.map((node) => node.nodeKey),
    memberSet,
    entryKey: entry.to,
    exitKey: exitNode.nodeKey,
  };
}

/**
 * 容器结构校验（C-C1，保存期即拒绝，报错到 node 级）
 *
 * 规则：
 *   1) parentBatchKey 必须指向已存在的 batch 节点；start/end/batch 不能进容器（不支持嵌套容器）；
 *   2) 容器必须单入口：batch 节点的唯一下游就是容器入口，且入口只有这一条入边；
 *   3) 容器必须单出口：恰好 1 个成员有容器外出边；其余成员的出边必须留在容器内；
 *   4) 容器内 branch 的任何出边都不得指向容器外（内部不允许 branch 出容器）；
 *   5) 所有成员从入口可达（否则有节点永远不会被执行）。
 */
export function validateBatchContainers(def: WorkflowDefinition): void {
  const nodeMap = new Map(def.nodes.map((node) => [node.nodeKey, node]));

  // 1) 归属字段本身是否合法（即使没有 batch 节点也要查，防止脏数据静默存在）
  for (const node of def.nodes) {
    const parentKey = String(node.parentBatchKey ?? '').trim();
    if (!parentKey) continue;
    const parent = nodeMap.get(parentKey);
    if (!parent) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 parentBatchKey 指向不存在的节点: ' + parentKey,
      );
    }
    if (parent.nodeType !== 'batch') {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 parentBatchKey=' + parentKey + ' 不是 batch 容器节点（实际 ' + parent.nodeType + '）',
      );
    }
    if (node.nodeKey === parentKey) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + node.nodeKey + ' 不能把自己声明为容器');
    }
    if (node.nodeType === 'start' || node.nodeType === 'end') {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (' + node.nodeType + ') 不能归属批量容器（start/end 必须在容器外）',
      );
    }
    if (node.nodeType === 'batch') {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + node.nodeKey + ' 不能归属另一个容器（暂不支持嵌套容器）',
      );
    }
    // C-F：approval 会挂起整条 run，放进入迭代容器会出现「一项等人确认、其余项已执行」的半状态，本轮不支持
    if (node.nodeType === 'approval') {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (approval) 不能归属批量容器（人工确认必须在容器外的串行链路上）',
      );
    }
  }

  // 2) 逐个容器校验入口/出口/可达性
  for (const batchNode of def.nodes.filter((node) => node.nodeType === 'batch')) {
    normalizeBatchConfig(batchNode);
    const members = def.nodes.filter((node) => node.parentBatchKey === batchNode.nodeKey);
    if (!members.length) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 没有任何成员节点（子节点需设置 parentBatchKey=' + batchNode.nodeKey + '）',
      );
    }
    const memberSet = new Set(members.map((node) => node.nodeKey));

    const batchOutgoing = def.edges.filter((edge) => edge.from === batchNode.nodeKey);
    if (batchOutgoing.length !== 1) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 必须恰有 1 条出边指向容器入口（实际 ' + batchOutgoing.length + ' 条）',
      );
    }
    const entryKey = batchOutgoing[0].to;
    if (!memberSet.has(entryKey)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 的唯一出边必须指向容器内入口节点（实际 ' + entryKey + '）',
      );
    }
    const entryIncoming = def.edges.filter((edge) => edge.to === entryKey);
    if (entryIncoming.length !== 1) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 必须单入口：入口 ' + entryKey + ' 只能有 batch 一条入边（实际 ' + entryIncoming.length + ' 条）',
      );
    }

    for (const member of members) {
      if (member.nodeKey === entryKey) continue;
      const incoming = def.edges.filter((edge) => edge.to === member.nodeKey);
      if (incoming.some((edge) => !memberSet.has(edge.from))) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '批量容器 ' + batchNode.nodeKey + ' 内节点 ' + member.nodeKey + ' 存在来自容器外的入边（容器必须单入口）',
        );
      }
    }

    // 迭代级输出不写 run 变量（否则第二项就会 VAR_REDEFINED）；聚合由容器的 outputs 承担
    for (const member of members) {
      if ((member.outputs ?? []).length) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '批量容器 ' + batchNode.nodeKey + ' 内节点 ' + member.nodeKey + ' 不能声明 outputs（迭代级输出不写 run 变量，请用容器的 outputs 聚合）',
        );
      }
    }

    for (const member of members) {
      if (member.nodeType !== 'branch') continue;
      const outside = def.edges.find((edge) => edge.from === member.nodeKey && !memberSet.has(edge.to));
      if (outside) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '批量容器 ' + batchNode.nodeKey + ' 内的 branch 节点 ' + member.nodeKey + ' 有出边指向容器外 ' + outside.to +
            '（容器内部不允许 branch 出容器）',
        );
      }
    }

    const exits = members.filter((member) => def.edges.some((edge) => edge.from === member.nodeKey && !memberSet.has(edge.to)));
    if (exits.length !== 1) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 必须单出口（实际 ' + exits.length + ' 个：' + exits.map((node) => node.nodeKey).join(', ') + '）',
      );
    }
    if (exits[0].nodeType === 'branch') {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 的出口不能是 branch 节点（' + exits[0].nodeKey + '）',
      );
    }

    // 可达性：入口沿容器内部边必须能到达每个成员
    const reached = new Set<string>([entryKey]);
    const queue = [entryKey];
    while (queue.length) {
      const current = queue.shift() as string;
      for (const edge of def.edges) {
        if (edge.from === current && memberSet.has(edge.to) && !reached.has(edge.to)) {
          reached.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    const unreached = members.filter((node) => !reached.has(node.nodeKey)).map((node) => node.nodeKey);
    if (unreached.length) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '批量容器 ' + batchNode.nodeKey + ' 内节点从入口 ' + entryKey + ' 不可达: ' + unreached.join(', '),
      );
    }
  }
}

/**
 * 图结构约束（编辑器保存草稿前必过，引擎执行时同样成立）：
 *   1) 有且仅有一个 start、一个 end；
 *   2) start 无入边、end 无出边；
 *   3) 除 branch 外，每个节点最多一条出边（顺序执行器只认单出边，多出边等于静默丢弃分支）；
 *      branch 反而要求 ≥2 条出边，且必须恰有 1 条 default、每条非默认边有可定位的 conditionKey + label；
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
    const nodeEdges = def.edges.filter((edge) => edge.from === node.nodeKey);
    const targets = outgoing.get(node.nodeKey) ?? [];

    if (node.nodeType === 'branch') {
      assertBranchShape(node, nodeEdges);
      continue;
    }
    // 非 branch 节点：单出边是硬约束（多出边会被顺序执行器静默丢弃，必须在保存期拦住）
    if (targets.length > 1) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (' + node.nodeType + ') 有 ' + targets.length + ' 条出边 (' + targets.join(', ') + ')；顺序执行器只允许单出边（多出边请改用 branch 节点）',
      );
    }
    if (node.nodeType !== 'end' && targets.length === 0) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (' + node.nodeType + ') 没有出边，执行会在此中断',
      );
    }
  }

  // C-C1：批量容器结构（单入口/单出口、branch 不出容器、成员可达），非法定义在保存期即拒绝
  validateBatchContainers(def);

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

  validateNodeRewind(def);
}

/** 允许发起失败回退的节点类型 */
const REWIND_SOURCE_TYPES = new Set(['llm', 'rule', 'tool', 'validate', 'branch']);
/** 允许作为失败回退目标的节点类型（start 允许作为回到流程起点的兜底） */
const REWIND_TARGET_TYPES = new Set(['start', 'llm', 'rule', 'tool', 'validate', 'branch']);

/** 沿 nextOf 方向收集可达节点（不含起点自身） */
function collectReachable(startKey: string, nextOf: Map<string, string[]>): Set<string> {
  const seen = new Set<string>();
  const queue = [...(nextOf.get(startKey) ?? [])];
  while (queue.length) {
    const key = queue.shift() as string;
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push(...(nextOf.get(key) ?? []));
  }
  return seen;
}

/**
 * 失败回退配置校验（与前端 useGraphValidation 同口径）。
 *
 * 为什么限制这么严：回退会重新执行一段图，若段内存在写副作用或变量写入，
 * 重复执行会破坏「写一次不可变」与业务幂等；一期只允许纯读/纯计算段回退。
 */
function validateNodeRewind(def: WorkflowDefinition): void {
  const nodeMap = new Map(def.nodes.map((node) => [node.nodeKey, node]));
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const edge of def.edges) {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);
  }

  for (const node of def.nodes) {
    const rewindTo = String(node.rewindTo ?? '').trim();
    if (!rewindTo) {
      if (node.maxRewindAttempts !== null && node.maxRewindAttempts !== undefined) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + node.nodeKey + ' 配置了 maxRewindAttempts 但没有配置 rewindTo',
        );
      }
      continue;
    }
    if (!REWIND_SOURCE_TYPES.has(String(node.nodeType))) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' (' + node.nodeType + ') 不支持失败回退；仅支持 llm / rule / tool / validate / branch',
      );
    }
    if (node.parentBatchKey) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 属于批量容器，一期不支持容器内失败回退',
      );
    }
    const maxAttempts = node.maxRewindAttempts ?? 1;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 maxRewindAttempts 必须是 1~3 的整数（当前 ' + String(maxAttempts) + '）',
      );
    }

    const target = nodeMap.get(rewindTo);
    if (!target) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 rewindTo 指向不存在的节点: ' + rewindTo,
      );
    }
    if (target.nodeKey === node.nodeKey) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, '节点 ' + node.nodeKey + ' 的 rewindTo 不能指向自身');
    }
    if (!REWIND_TARGET_TYPES.has(String(target.nodeType))) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 rewindTo 不能是 ' + target.nodeType + ' 节点: ' + rewindTo,
      );
    }
    if (target.parentBatchKey) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 rewindTo 目标属于批量容器，一期不支持容器内失败回退: ' + rewindTo,
      );
    }

    const downstreamOfTarget = collectReachable(target.nodeKey, outgoing);
    if (!downstreamOfTarget.has(node.nodeKey)) {
      throw WorkflowError.from(
        ENGINE_ERRORS.INVALID_DEFINITION,
        '节点 ' + node.nodeKey + ' 的 rewindTo 必须是上游节点（' + rewindTo + ' 无法到达 ' + node.nodeKey + '）',
      );
    }
    // 回退段 = target 的下游 ∩ node 的上游（含两端），只校验真正会被重跑的节点
    const upstreamOfNode = collectReachable(node.nodeKey, incoming);
    const segment = new Set<string>([target.nodeKey, node.nodeKey]);
    for (const key of downstreamOfTarget) {
      if (upstreamOfNode.has(key)) segment.add(key);
    }
    for (const key of segment) {
      const item = nodeMap.get(key);
      if (!item) continue;
      if (item.nodeType === 'batch' || item.nodeType === 'approval' || item.nodeType === 'workflow') {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + node.nodeKey + ' 的回退段包含不支持的节点类型 ' + item.nodeType + ': ' + key,
        );
      }
      if (item.writeEffect === true) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + node.nodeKey + ' 的回退段包含写副作用节点，重复执行会破坏幂等: ' + key,
        );
      }
      if ((item.outputs?.length ?? 0) > 0) {
        throw WorkflowError.from(
          ENGINE_ERRORS.INVALID_DEFINITION,
          '节点 ' + node.nodeKey + ' 的回退段包含变量写入节点，重复执行语义不明确: ' + key,
        );
      }
    }
  }
}

/** 保存草稿的完整定义校验：规范化 + 图结构约束 */
export function assertDefinitionForSave(raw: unknown): WorkflowDefinition {
  const def = normalizeDefinition(raw);
  validateGraphShape(def);
  return def;
}
