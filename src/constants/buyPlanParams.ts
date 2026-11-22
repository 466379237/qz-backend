/**
 * 个人复盘「买入计划 / 基数 / 违纪」常量与默认口径（唯一事实来源）
 *
 * 为什么集中在此：
 *   - 4 项配置既写入 sys_configs（迁移 224，可被页面修改），又作为后端默认值兜底；
 *     默认值只允许存在这一份，避免「迁移 SQL 一套、代码一套」的漂移；
 *   - 状态/类型/严重级别被 schema、检测服务、接口共用，集中定义避免字符串拼写不一致。
 *
 * P0 边界（与《05-方案评审与P0实施计划》一致）：
 *   - 只做「检测 + 登记 + 提醒」，不做行情触发判定与自动结算；
 *   - 违纪只提醒，不阻断复盘、不阻断快照上传。
 */

/** 配置分组（sys_configs.config_group） */
export const BUY_PLAN_CONFIG_GROUP = 'review';

/** 买入计划状态（P0 不含 TRIGGERED，行情触发判定在 P1） */
export const BUY_PLAN_CONDITION_STATUS = {
  PENDING: 'PENDING',
  PARTIAL_FILLED: 'PARTIAL_FILLED',
  FILLED: 'FILLED',
  CANCELLED: 'CANCELLED',
} as const;
export type BuyPlanConditionStatus =
  (typeof BUY_PLAN_CONDITION_STATUS)[keyof typeof BUY_PLAN_CONDITION_STATUS];

/** 执行状态：由 operation_records 成交匹配推进 */
export const BUY_PLAN_EXECUTION_STATUS = {
  NO_FILL: 'NO_FILL',
  PARTIAL: 'PARTIAL',
  FULL: 'FULL',
  EXCEEDED: 'EXCEEDED',
  UNMATCHED: 'UNMATCHED',
} as const;
export type BuyPlanExecutionStatus =
  (typeof BUY_PLAN_EXECUTION_STATUS)[keyof typeof BUY_PLAN_EXECUTION_STATUS];

/**
 * 触发类型
 *
 * 为什么不支持 PRICE_TOUCH：quoteScheduler 的 ScheduledQuote 只有 price/prevClose/volume，
 * 没有当日最高/最低价，也无行情时间戳，无法判断「是否触碰过」。
 */
export const BUY_PLAN_TRIGGER_TYPE = {
  PRICE_BELOW: 'PRICE_BELOW',
  PRICE_ABOVE: 'PRICE_ABOVE',
} as const;
export type BuyPlanTriggerType =
  (typeof BUY_PLAN_TRIGGER_TYPE)[keyof typeof BUY_PLAN_TRIGGER_TYPE];

/** 基数来源 */
export const BASELINE_SOURCE = {
  /** 新增股票：当日首笔买入数量即基数 */
  FIRST_TRADE: 'FIRST_TRADE',
  /** 上一复盘已持有：上一复盘持仓数量即基数 */
  CARRY: 'CARRY',
  /** 买入计划首次成交 */
  PLAN_FILL: 'PLAN_FILL',
  /** 用户手动设定 */
  MANUAL: 'MANUAL',
  /** 用户指定某笔做T记录转基数 */
  T_RECORD: 'T_RECORD',
} as const;
export type BaselineSource = (typeof BASELINE_SOURCE)[keyof typeof BASELINE_SOURCE];

/** 基数状态 */
export const BASELINE_STATUS = {
  SET: 'SET',
  BROKEN: 'BROKEN',
} as const;
export type BaselineStatus = (typeof BASELINE_STATUS)[keyof typeof BASELINE_STATUS];

/** 违纪类型 */
export const DISCIPLINE_VIOLATION_TYPE = {
  /** 新增股票（上一复盘无该标的）且未建买入计划 */
  UNRECORDED_BUY: 'UNRECORDED_BUY',
  /** 存量持仓净增仓，且无法被已登记的做T解释 */
  UNRECORDED_T: 'UNRECORDED_T',
} as const;
export type DisciplineViolationType =
  (typeof DISCIPLINE_VIOLATION_TYPE)[keyof typeof DISCIPLINE_VIOLATION_TYPE];

/** 严重级别：INFO=只提醒；WARN=违纪 */
export const DISCIPLINE_SEVERITY = {
  INFO: 'INFO',
  WARN: 'WARN',
} as const;
export type DisciplineSeverity = (typeof DISCIPLINE_SEVERITY)[keyof typeof DISCIPLINE_SEVERITY];

/** 违纪状态（P0 无聊天补录，故不含 CLARIFYING/CLASSIFIED/RESOLVED） */
export const DISCIPLINE_STATUS = {
  PENDING: 'PENDING',
  ACKNOWLEDGED: 'ACKNOWLEDGED',
  DISMISSED: 'DISMISSED',
  WAIVED: 'WAIVED',
} as const;
export type DisciplineStatus = (typeof DISCIPLINE_STATUS)[keyof typeof DISCIPLINE_STATUS];

/** 配置默认值（与迁移 224 的 sys_configs 默认值必须一致） */
export const BUY_PLAN_CONFIG_DEFAULTS = {
  /** 买入计划/检测总开关 */
  enabled: true,
  /** 违纪自动检测开关 */
  autoCheck: true,
  /** 计划默认有效交易日数 */
  validTradingDays: 1,
  /** 数量匹配容差（0=偏差即提醒） */
  qtyTolerance: 0,
} as const;
