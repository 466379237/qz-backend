/**
 * 战法类评估条件识别字段（专门识别符号）的唯一事实来源。
 *
 * 约定：所有「战法」类评估条件的 dict_value 一律以 STRATEGY_PREFIX（strategy_）开头，
 * 用于与普通评估条件（macd_golden_cross、from_channel 等）区分。
 * 后续业务逻辑通过 isStrategyValue() / strategyName() 判定是否为战法、是哪一种战法。
 *
 * 新增战法时：在此补充一个枚举键，并在迁移脚本中以同值插入 assessment_condition 数据字典，
 * 保持「字典真实数据」与「常量清单」同步。
 */
export const STRATEGY_PREFIX = 'strategy_';

/** 战法识别字段清单：dict_value = STRATEGY_PREFIX + 策略标识 */
export const ASSESSMENT_STRATEGIES = {
  MA38: 'strategy_ma38',
} as const;

export type AssessmentStrategy = (typeof ASSESSMENT_STRATEGIES)[keyof typeof ASSESSMENT_STRATEGIES];

/** 判断某评估条件 dict_value 是否为战法类型 */
export function isStrategyValue(value: string): boolean {
  return value.startsWith(STRATEGY_PREFIX);
}

/** 从 dict_value 中提取战法策略标识（如 'strategy_ma38' -> 'ma38'），非战法返回 null */
export function strategyName(value: string): string | null {
  return isStrategyValue(value) ? value.slice(STRATEGY_PREFIX.length) : null;
}

/**
 * 内置战法维度键清单（strategies.strategy_key，迁移 118 播种）。
 * 这些战法拥有后端内置信号计算实现（见 review.service 战法快照），
 * 在战法管理中受保护：strategy_key 不可改、不可删除、可启停。
 * 注意：自建战法 strategy_key 也会以 STRATEGY_PREFIX 开头但不在本清单中。
 */
export const BUILTIN_STRATEGY_KEYS = ['pullbackLine', 'ma3ma8', 'macd', 'macdFast', 'obv', 'rsi'] as const;

export type BuiltinStrategyKey = (typeof BUILTIN_STRATEGY_KEYS)[number];