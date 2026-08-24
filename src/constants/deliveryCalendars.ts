/**
 * 交割日类型 ↔ 名称 映射
 * 供计划日历生成交割日提醒（weeklyPlan.service）、内置规则种子（scheduledPlan.service）、
 * 前端展示（ScheduledPlans.vue / ScheduledPlanFormDialog.vue）共用。
 * delivery_type 值：INDEX_FUTURES / ETF_OPTIONS / A50；空字符串表示「用户自建的全量交割日提醒」规则。
 */
export const DELIVERY_TYPES = {
  INDEX_FUTURES: '股指期货交割日',
  ETF_OPTIONS: 'ETF期权交割日',
  A50: '富时A50交割日',
} as const;

export type DeliveryType = keyof typeof DELIVERY_TYPES;

/** 内置交割日规则默认名称（模板：交割日提醒·股指期货交割日） */
export function deliveryRuleName(type: DeliveryType): string {
  return `交割日提醒·${DELIVERY_TYPES[type]}`;
}

/**
 * 交割日名称（DELIVERY_TYPES 值，如“股指期货交割日”）→ 类型键 反向映射
 * 供 weeklyPlan.service 将 getMonthDeliveryInfo 产生的名称映射回类型，以按规则 enabled 过滤
 */
export const DELIVERY_TYPE_BY_NAME: Record<string, DeliveryType> = Object.fromEntries(
  Object.entries(DELIVERY_TYPES).map(([key, name]) => [name, key as DeliveryType]),
) as Record<string, DeliveryType>;