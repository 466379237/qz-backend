import { sysConfigService } from '../../services/sysConfig.service.js';

/**
 * 工作流配置与行情工作流映射
 *
 * 2026-11 决策：已迁移的链路（9 条 LLM 链路 + 行情数据域）**全量走工作流**，
 * 不再读取总开关 / 灰度白名单 / 单链路开关，失败一律 fail_fast（不回落 legacy）。
 * sys_configs 里的 ai_workflow_* 键与 GET/PUT /ai-workflows/configs 接口保留（仅回显与写参数），
 * 但不再参与任何路由判定。
 */

/** 股票测评工作流的稳定业务键（代码只认这个，不认 workflowName） */
export const STOCK_EVAL_WORKFLOW_KEY = 'stock_eval_v1';

/** 投资事件解读工作流的稳定业务键（M1 第 1 条链路） */
export const INVESTMENT_EVENT_WORKFLOW_KEY = 'investment_event_v1';

/** 复盘事件语义筛选工作流的稳定业务键（每次复盘 1 个 LLM 节点，≤50 候选） */
export const INVESTMENT_EVENT_REVIEW_SCREEN_WORKFLOW_KEY = 'investment_event_review_screen_v1';

/** 定时 AI 盯盘工作流的稳定业务键（M1 第 2 条链路） */
export const SCHEDULED_AI_WATCH_WORKFLOW_KEY = 'scheduled_ai_watch_v1';

/** 热点周度复盘工作流的稳定业务键（已废弃：由统一周期复盘 period_review_v1 取代，保留回显） */
export const HOTSPOT_WEEKLY_REVIEW_WORKFLOW_KEY = 'hotspot_weekly_review_v1';

/** 统一周期复盘工作流的稳定业务键（周/月共用，period=week|month 入参驱动） */
export const PERIOD_REVIEW_WORKFLOW_KEY = 'period_review_v1';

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

/** 通用技术面判断子工作流的稳定业务键（洗盘/破位/洗盘结束，供其他链路以 workflow 节点复用） */
export const TECH_PATTERN_JUDGE_WORKFLOW_KEY = 'tech_pattern_judge_v1';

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
    configName: 'AI 工作流总开关（已废弃）',
    description: '已废弃：链路全量常开，本键仅保留回显，不再参与判定',
  },
  {
    key: 'ai_workflow_rollout_user_ids',
    defaultValue: '',
    type: 'csv',
    configName: 'AI 工作流灰度用户白名单（已废弃）',
    description: '已废弃：不再有灰度分流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_stock_eval_v1_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '股票测评工作流开关（stock_eval_v1，已废弃）',
    description: '已废弃：股票测评恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_investment_event_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '投资事件解读工作流开关（investment_event_v1，已废弃）',
    description: '已废弃：投资事件解读恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_scheduled_ai_watch_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '定时AI盯盘工作流开关（scheduled_ai_watch_v1，已废弃）',
    description: '已废弃：定时 AI 盯盘恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_weekly_review_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点周度复盘工作流开关（hotspot_weekly_review_v1，已废弃）',
    description: '已废弃：热点周度复盘恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_hotspot_query_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点风向查询工作流开关（hotspot_query_v1，已废弃）',
    description: '已废弃：热点风向查询恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_watchlist_purchase_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '关注股购入检查工作流开关（watchlist_purchase_v1，已废弃）',
    description: '已废弃：关注股购入检查恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_channel_holding_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '渠道商持仓检查工作流开关（channel_holding_v1，已废弃）',
    description: '已废弃：渠道商持仓检查恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_review_overview_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '复盘总览工作流开关（review_overview_v1，已废弃）',
    description: '已废弃：复盘总览恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_review_stock_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '复盘逐股工作流开关（review_stock_v1，已废弃）',
    description: '已废弃：复盘逐股恒走工作流，本键仅保留回显',
  },
  // ---- M2 缺口 4：写开关（唯一还在生效的开关层） ----
  // 链路已全量常开，写开关仍独立判定：关闭时链路照常执行，但 writeEffect 节点只产 would_write 提案。
  {
    key: 'ai_workflow_stock_eval_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '股票测评写开关（stock_eval_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仅本开关判定）',
  },
  {
    key: 'ai_workflow_investment_event_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '投资事件解读写开关（investment_event_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仅本开关判定）',
  },
  {
    key: 'ai_workflow_scheduled_ai_watch_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '定时AI盯盘写开关（scheduled_ai_watch_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仅本开关判定）',
  },
  {
    key: 'ai_workflow_hotspot_weekly_review_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点周度复盘写开关（hotspot_weekly_review_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仅本开关判定）',
  },
  {
    key: 'ai_workflow_hotspot_query_v1_write_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '热点风向查询写开关（hotspot_query_v1）',
    description: 'false=写节点只产提案；true=允许落业务表（仅本开关判定）',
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
    defaultValue: 'fail_fast',
    type: 'enum',
    enumValues: ['legacy_on_error', 'fail_fast'],
    configName: '工作流失败回落策略（已废弃）',
    description: '已废弃：业务侧恒为 fail_fast（失败直接报错，不回落 legacy），本键仅保留回显',
  },
  {
    key: 'ai_workflow_market_data_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '行情数据获取域总开关（已废弃）',
    description: '已废弃：行情数据恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_market_quote_v1_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '实时行情工作流开关（market_quote_v1，已废弃）',
    description: '已废弃：实时行情恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_market_kline_v1_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '日K工作流开关（market_kline_v1，已废弃）',
    description: '已废弃：日K数据恒走工作流，本键仅保留回显',
  },
  {
    key: 'ai_workflow_market_sector_v1_enabled',
    defaultValue: 'false',
    type: 'bool',
    configName: '板块工作流开关（market_sector_v1，已废弃）',
    description: '已废弃：板块数据恒走工作流，本键仅保留回显',
  },
  {
    key: 'market_data_run_retention_days',
    defaultValue: '3',
    type: 'int',
    configName: '行情工作流执行记录保留天数',
    description: '数据获取工作流 run/step/vars 的保留天数；清理任务只作用于 market_* 三条工作流',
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

/** 行情数据获取类型 */
export type MarketDataType = 'QUOTE' | 'KLINE' | 'SECTOR';

export interface MarketDataRolloutDecision {
  /** 本次类型对应的数据获取工作流 */
  workflowKey: string;
  reason: 'enabled';
  /** 固定 fail_fast：工作流失败直接返回失败，不再回落 legacy 链 */
  fallbackPolicy: 'fail_fast';
}

const MARKET_DATA_WORKFLOW_BY_TYPE: Record<MarketDataType, string> = {
  QUOTE: 'market_quote_v1',
  KLINE: 'market_kline_v1',
  SECTOR: 'market_sector_v1',
};

/**
 * 行情数据获取工作流映射（系统级，无开关）
 *
 * 只保留 type → workflowKey 映射供调用方选择工作流；域开关与单类型开关不再参与判定。
 */
export function resolveMarketDataRollout(type: MarketDataType): MarketDataRolloutDecision {
  return {
    workflowKey: MARKET_DATA_WORKFLOW_BY_TYPE[type],
    reason: 'enabled',
    fallbackPolicy: 'fail_fast',
  };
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
    description: 'false=写节点只产提案；true=允许落业务表（仅本开关判定）',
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
