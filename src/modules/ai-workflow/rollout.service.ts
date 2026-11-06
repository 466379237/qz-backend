import { loadEngineConfig } from './engine.js';
import { sysConfigService } from '../../services/sysConfig.service.js';
import { logger } from '../../utils/logger.js';

/**
 * 灰度判定与回落策略（拆解 T21 / T23 / T24）
 *
 * 硬约束：
 *   1) 三种行为（旧路径 / 工作流 / 失败回落旧路径）只由 sys_configs 决定，
 *      **不把开关硬编码进任何业务分支**；
 *   2) 每次请求都重新读配置（loadEngineConfig 无进程缓存），改配置即生效，无需发版/重启（AC-12）；
 *   3) 判定为「与」关系：总开关 AND 白名单命中 AND 单流程开关；
 *   4) 脏值容错：布尔/整数脏值按默认值处理（engine 已告警），白名单脏 token 丢弃并告警。
 */

/** 股票测评工作流的稳定业务键（代码只认这个，不认 workflowName） */
export const STOCK_EVAL_WORKFLOW_KEY = 'stock_eval_v1';

/** 投资事件解读工作流的稳定业务键（M1 第 1 条链路） */
export const INVESTMENT_EVENT_WORKFLOW_KEY = 'investment_event_v1';

/** 定时 AI 盯盘工作流的稳定业务键（M1 第 2 条链路） */
export const SCHEDULED_AI_WATCH_WORKFLOW_KEY = 'scheduled_ai_watch_v1';

/** 热点周度复盘工作流的稳定业务键（M1 第 3 条链路） */
export const HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY = 'hotspot_weekly_review_v1';

/** 热点风向查询工作流的稳定业务键（M2 第 1 条链路） */
export const HOTSPOT_QUERY_WORKFLOW_KEY = 'hotspot_query_v1';

/** 关注股购入检查工作流的稳定业务键（M2 第 2 条链路） */
export const WATCHLIST_PURCHASE_WORKFLOW_KEY = 'watchlist_purchase_v1';

/** 渠道商持仓检查工作流的稳定业务键（M2 第 3 条链路） */
export const CHANNEL_HOLDING_WORKFLOW_KEY = 'channel_holding_v1';

/** 复盘总览工作流的稳定业务键（M3 第 1 条链路） */
export const REVIEW_OVERVIEW_WORKFLOW_KEY = 'review_overview_v1';

/** 复盘逐股工作流的稳定业务键（M3 第 2 条链路） */
export const REVIEW_STOCK_WORKFLOW_KEY = 'review_stock_v1';

/** 灰度配置项元数据（GET 接口回显 + PUT 白名单校验共用同一份事实源） */
export interface WorkflowConfigDef {
  key: string;
  defaultValue: string;
  type: 'bool' | 'int' | 'csv' | 'enum';
  enumValues?: readonly string[];
  configName: string;
  description: string;
}

export const AI_WORKFLOW_CONFIG_DEFS: readonly WorkflowConfigDef[] = [
  {
    key: 'ai_workflow_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: 'AI 工作流总开关',
    description: 'false=所有链路走旧路径；true=按灰度白名单与单流程开关放行（三者为「与」关系）',
  },
  {
    key: 'ai_workflow_rollout_user_ids',
    defaultValue: '',
    type: 'csv',
    configName: 'AI 工作流灰度用户白名单',
    description: '逗号分隔 userId；空=全关，* = 全量开启；脏值丢弃并告警',
  },
  {
    key: 'ai_workflow_stock_eval_v1_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '股票测评工作流开关（stock_eval_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效',
  },
  {
    key: 'ai_workflow_investment_event_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '投资事件解读工作流开关（investment_event_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时该链路走原 service 路径',
  },
  {
    key: 'ai_workflow_scheduled_ai_watch_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '定时AI盯盘工作流开关（scheduled_ai_watch_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时定时任务走原 service 路径',
  },
  {
    key: 'ai_workflow_weekly_review_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点周度复盘工作流开关（hotspot_weekly_review_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时周报走原 service 路径',
  },
  {
    key: 'ai_workflow_hotspot_query_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点风向查询工作流开关（hotspot_query_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时热点查询走原 service 路径',
  },
  {
    key: 'ai_workflow_watchlist_purchase_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '关注股购入检查工作流开关（watchlist_purchase_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时关注股购入检查走原 service 路径',
  },
  {
    key: 'ai_workflow_channel_holding_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '渠道商持仓检查工作流开关（channel_holding_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时渠道商持仓检查走原 service 路径',
  },
  {
    key: 'ai_workflow_review_overview_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '复盘总览工作流开关（review_overview_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时复盘总览走原 review.provider 路径',
  },
  {
    key: 'ai_workflow_review_stock_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '复盘逐股工作流开关（review_stock_v1）',
    description: '单流程开关，仅当总开关与白名单同时命中时才生效；关闭时逐股复盘走原 review.provider 串行路径',
  },
  // ---- M2 缺口 4：写开关（第三层，默认关） ----
  // 三层关系：总开关 → 链路开关 → 写开关，任一为关都不许真写业务表。
  // 写开关关闭时链路照常执行，但 writeEffect 节点只产 would_write 提案。
  {
    key: 'ai_workflow_stock_eval_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '股票测评写开关（stock_eval_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仍需总开关、链路开关同时为开）',
  },
  {
    key: 'ai_workflow_investment_event_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '投资事件解读写开关（investment_event_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仍需总开关、链路开关同时为开）',
  },
  {
    key: 'ai_workflow_scheduled_ai_watch_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '定时AI盯盘写开关（scheduled_ai_watch_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仍需总开关、链路开关同时为开）',
  },
  {
    key: 'ai_workflow_hotspot_weekly_review_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点周度复盘写开关（hotspot_weekly_review_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仍需总开关、链路开关同时为开）',
  },
  {
    key: 'ai_workflow_hotspot_query_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点风向查询写开关（hotspot_query_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仍需总开关、链路开关同时为开）',
  },
  {
    key: 'ai_workflow_node_timeout_ms',
    defaultValue: '60000',
    type: 'int',
    configName: '工作流节点超时(毫秒)',
    description: '节点默认超时；llm 节点实际取 min(本值, 模型超时, 120000)',
  },
  {
    key: 'ai_workflow_node_max_retry',
    defaultValue: '1',
    type: 'int',
    configName: '工作流节点重试次数',
    description: '节点默认重试次数，总尝试数=1+本值；llm 重试会重复计费，由 max_llm_calls 二次约束',
  },
  {
    key: 'ai_workflow_max_steps',
    defaultValue: '20',
    type: 'int',
    configName: '单次执行最大步数',
    description: '超过即判失败并返回 2001，用于快速暴露 edges 成环之类的配置错误',
  },
  {
    key: 'ai_workflow_max_llm_calls',
    defaultValue: '4',
    type: 'int',
    configName: '单次执行 LLM 调用上限',
    description: '含防占位纠偏重做的第 2 次；超过即终止本次执行',
  },
  {
    key: 'ai_workflow_fallback_policy',
    defaultValue: 'legacy_on_error',
    type: 'enum',
    enumValues: ['legacy_on_error', 'fail_fast'],
    configName: '工作流失败回落策略',
    description: 'legacy_on_error=失败自动回落旧路径并标记 fallback_used；fail_fast=直接返回错误',
  },
];

/** 配置非法（接口层映射为 1001） */
export class WorkflowConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowConfigError';
  }
}

export interface WorkflowConfigItem {
  key: string;
  value: string;
  defaultValue: string;
  description: string;
}

export type RolloutReason =
  | 'workflow_disabled'
  | 'rollout_empty'
  | 'not_in_rollout'
  | 'stock_eval_v1_disabled'
  | 'investment_event_disabled'
  | 'scheduled_ai_watch_disabled'
  | 'weekly_review_disabled'
  | 'hotspot_query_disabled'
  | 'watchlist_purchase_disabled'
  | 'channel_holding_disabled'
  | 'review_overview_disabled'
  | 'review_stock_disabled'
  | 'enabled';

export interface RolloutDecision {
  /** true=本次请求走工作流；false=原样走旧路径 */
  useWorkflow: boolean;
  reason: RolloutReason;
  /** 工作流失败后的动作：legacy_on_error=回落旧路径；fail_fast=直接抛错 */
  fallbackPolicy: 'legacy_on_error' | 'fail_fast';
}

/**
 * 灰度判定：与关系（总开关 AND 白名单 AND 单流程开关）
 *
 * 单流程差异只有最后一道：由各自开关 + 各自的 reason 决定，
 * 前三道（总开关/白名单）全链路共用，避免两条链路判定口径漂移。
 */
async function resolveRollout(
  userId: number,
  isSingleChainEnabled: (config: EngineConfigLike) => boolean,
  singleDisabledReason: RolloutReason,
): Promise<RolloutDecision> {
  const config = await loadEngineConfig();
  const base = { fallbackPolicy: config.fallbackPolicy } as const;

  if (!config.enabled) {
    return { ...base, useWorkflow: false, reason: 'workflow_disabled' };
  }

  const raw = String(config.rolloutUserIds ?? '').trim();
  if (!raw) {
    return { ...base, useWorkflow: false, reason: 'rollout_empty' };
  }

  const hitRollout = matchesRollout(raw, userId);
  if (!hitRollout) {
    return { ...base, useWorkflow: false, reason: 'not_in_rollout' };
  }

  if (!isSingleChainEnabled(config)) {
    return { ...base, useWorkflow: false, reason: singleDisabledReason };
  }

  return { ...base, useWorkflow: true, reason: 'enabled' };
}

/** loadEngineConfig 的返回类型（仅取本文件需要的字段） */
type EngineConfigLike = Awaited<ReturnType<typeof loadEngineConfig>>;

/**
 * 股票测评链路灰度判定
 * @param userId 当前请求用户（JWT 解析出的 userId）
 */
export async function resolveStockEvalRollout(userId: number): Promise<RolloutDecision> {
  return resolveRollout(userId, (config) => config.stockEvalV1Enabled, 'stock_eval_v1_disabled');
}

/** 投资事件解读链路灰度判定（M1 第 1 条） */
export async function resolveInvestmentEventRollout(userId: number): Promise<RolloutDecision> {
  return resolveRollout(userId, (config) => config.investmentEventEnabled, 'investment_event_disabled');
}

/** 定时 AI 盯盘链路灰度判定（M1 第 2 条） */
export async function resolveScheduledAiWatchRollout(userId: number): Promise<RolloutDecision> {
  return resolveRollout(userId, (config) => config.scheduledAiWatchEnabled, 'scheduled_ai_watch_disabled');
}

/** 热点周度复盘链路灰度判定（M1 第 3 条） */
export async function resolveWeeklyReviewRollout(userId: number): Promise<RolloutDecision> {
  return resolveRollout(userId, (config) => config.weeklyReviewEnabled, 'weekly_review_disabled');
}

/**
 * 热点风向查询链路灰度判定（M2 第 1 条）
 *
 * 该链路是新增的第五条，不复用 EngineConfig 里已有的单流程开关字段，
 * 直接按配置键读一次（sys_configs 单行索引），避免为一条新链路改动 engine.ts / types.ts
 * 里与并行分支重叠的文件。
 */
export async function resolveHotspotQueryRollout(userId: number): Promise<RolloutDecision> {
  const row: any = await sysConfigService.getByKey('ai_workflow_hotspot_query_enabled');
  const text = row && !row.deletedAt ? String(row.configValue ?? '').trim().toLowerCase() : '';
  const enabled = text === 'true' || text === '1';
  return resolveRollout(userId, () => enabled, 'hotspot_query_disabled');
}

/** 关注股购入检查链路灰度判定（M2 第 2 条，与 hotspot_query 同一读法） */
export async function resolveWatchlistPurchaseRollout(userId: number): Promise<RolloutDecision> {
  const row: any = await sysConfigService.getByKey('ai_workflow_watchlist_purchase_enabled');
  const text = row && !row.deletedAt ? String(row.configValue ?? '').trim().toLowerCase() : '';
  const enabled = text === 'true' || text === '1';
  return resolveRollout(userId, () => enabled, 'watchlist_purchase_disabled');
}

/** 渠道商持仓检查链路灰度判定（M2 第 3 条，与 hotspot_query 同一读法） */
export async function resolveChannelHoldingRollout(userId: number): Promise<RolloutDecision> {
  const row: any = await sysConfigService.getByKey('ai_workflow_channel_holding_enabled');
  const text = row && !row.deletedAt ? String(row.configValue ?? '').trim().toLowerCase() : '';
  const enabled = text === 'true' || text === '1';
  return resolveRollout(userId, () => enabled, 'channel_holding_disabled');
}

/** 复盘总览链路灰度判定（M3 第 1 条，与 hotspot_query 同一读法） */
export async function resolveReviewOverviewRollout(userId: number): Promise<RolloutDecision> {
  const row: any = await sysConfigService.getByKey('ai_workflow_review_overview_enabled');
  const text = row && !row.deletedAt ? String(row.configValue ?? '').trim().toLowerCase() : '';
  const enabled = text === 'true' || text === '1';
  return resolveRollout(userId, () => enabled, 'review_overview_disabled');
}

/** 复盘逐股链路灰度判定（M3 第 2 条，与 hotspot_query 同一读法） */
export async function resolveReviewStockRollout(userId: number): Promise<RolloutDecision> {
  const row: any = await sysConfigService.getByKey('ai_workflow_review_stock_enabled');
  const text = row && !row.deletedAt ? String(row.configValue ?? '').trim().toLowerCase() : '';
  const enabled = text === 'true' || text === '1';
  return resolveRollout(userId, () => enabled, 'review_stock_disabled');
}

/**
 * 白名单匹配：'*' = 全量；逗号分隔 userId。
 * 脏 token（非数字）丢弃并告警；若一个有效 token 都没有，按「全关」处理。
 */
function matchesRollout(raw: string, userId: number): boolean {
  if (raw === '*') return true;
  const tokens = raw.split(',').map((item) => item.trim()).filter(Boolean);
  const valid = tokens.filter((item) => /^\d+$/.test(item));
  if (valid.length !== tokens.length) {
    logger.warn(`[ai-workflow] 灰度白名单含非法 userId，已按关闭处理这些项: ${raw}`);
  }
  if (!valid.length) return false;
  return valid.some((item) => Number(item) === Number(userId));
}

/** 读取 8 个灰度/执行参数（以 DB 为准，缺失时回落到默认值） */
export async function getWorkflowConfigs(): Promise<WorkflowConfigItem[]> {
  const rows = await sysConfigService.getList('ai_workflow');
  const map = new Map<string, string>();
  for (const row of rows as any[]) {
    if (row.deletedAt) continue;
    map.set(String(row.configKey), String(row.configValue ?? ''));
  }
  return AI_WORKFLOW_CONFIG_DEFS.map((def) => ({
    key: def.key,
    value: map.has(def.key) ? (map.get(def.key) as string) : def.defaultValue,
    defaultValue: def.defaultValue,
    description: def.description,
  }));
}

/** 校验并写入单个灰度配置；写后读回（AC-12 要求「必须有手动刷新手段」） */
export async function updateWorkflowConfig(key: string, value: unknown): Promise<WorkflowConfigItem> {
  const def = AI_WORKFLOW_CONFIG_DEFS.find((item) => item.key === key) ?? dynamicWriteSwitchDef(key);
  if (!def) {
    throw new WorkflowConfigError(`未知配置项: ${key}（仅接受 ai_workflow_* 白名单 key）`);
  }
  const text = normalizeConfigValue(def, value);

  const existing = await sysConfigService.getByKey(def.key);
  if (existing && !existing.deletedAt) {
    await sysConfigService.update(Number(existing.id), { configValue: text });
  } else {
    await sysConfigService.create({
      configKey: def.key,
      configValue: text,
      configName: def.configName,
      configGroup: 'ai_workflow',
      description: def.description,
    } as any);
  }

  const rows = await getWorkflowConfigs();
  const written = rows.find((item) => item.key === def.key);
  // 动态写开关（非四个固定链路）不在 defs 回显列表里，直接回显本次写入值
  if (!written) return { key: def.key, value: text, defaultValue: def.defaultValue, description: def.description };
  return written;
}

/**
 * 写开关配置键（三层中的第三层）：ai_workflow_<workflowKey>_write_enabled
 * 只允许写开关这一命名空间，不接受任意 ai_workflow_* key。
 */
export function writeSwitchKeyFor(workflowKey: string): string {
  return `ai_workflow_${workflowKey}_write_enabled`;
}

/** 动态工作流（非四个固定链路）的写开关定义；非写开关命名空间一律拒绝 */
function dynamicWriteSwitchDef(key: string): WorkflowConfigDef | null {
  if (!/^ai_workflow_[A-Za-z0-9_]+_write_enabled$/.test(key)) return null;
  const workflowKey = key.slice('ai_workflow_'.length, key.length - '_write_enabled'.length);
  return {
    key,
    defaultValue: 'false',
    type: 'bool',
    configName: `写开关（${workflowKey}）`,
    description: 'false=写节点只产提案；true=允许落业务表（仍需总开关、链路开关同时为开）',
  };
}

/** 按类型校验并归一化配置值（非法直接拒绝，不做静默纠正） */
function normalizeConfigValue(def: WorkflowConfigDef, value: unknown): string {
  const text = String(value ?? '').trim();
  if (def.type === 'bool') {
    const lower = text.toLowerCase();
    if (lower === 'true' || lower === '1') return 'true';
    if (lower === 'false' || lower === '0' || lower === '') return 'false';
    throw new WorkflowConfigError(`${def.key} 只接受 true/false（或 1/0），收到: ${text}`);
  }
  if (def.type === 'int') {
    if (!/^\d+$/.test(text)) {
      throw new WorkflowConfigError(`${def.key} 只接受非负整数，收到: ${text}`);
    }
    return String(Number(text));
  }
  if (def.type === 'enum') {
    if (!def.enumValues || !def.enumValues.includes(text)) {
      throw new WorkflowConfigError(`${def.key} 只接受 ${def.enumValues?.join(' / ')}，收到: ${text}`);
    }
    return text;
  }
  // csv：空串=全关；'*'=全量；否则必须是逗号分隔的正整数 userId
  if (text === '' || text === '*') return text;
  const tokens = text.split(',').map((item) => item.trim()).filter(Boolean);
  if (!tokens.length || tokens.some((item) => !/^\d+$/.test(item))) {
    throw new WorkflowConfigError(`${def.key} 只接受空串 / '*' / 逗号分隔的 userId，收到: ${text}`);
  }
  return tokens.join(',');
}
