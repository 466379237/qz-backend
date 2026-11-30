/**
 * 股感训练常量（唯一事实来源）
 *
 * 为什么集中在此：费率与默认值同时被会话创建、撮合引擎、表单校验消费，
 * 分散写死会出现「引擎按 0.0003 算、校验按 0.0005 算」的漂移。
 * 后续若需要运营可调，再整体迁到 sys_configs（group=training），本文件保留兜底默认值。
 */

/** 佣金费率（双边） */
export const TRAINING_COMMISSION_RATE = 0.0003;

/** 单笔最低佣金（元） */
export const TRAINING_MIN_COMMISSION = 5;

/** 印花税（仅卖出） */
export const TRAINING_STAMP_TAX_RATE = 0.0005;

/** 初始资金下限 */
export const TRAINING_MIN_CASH = 10000;

/** 默认初始资金 */
export const TRAINING_DEFAULT_CASH = 100000;

/** 默认最大亏损阈值（%） */
export const TRAINING_DEFAULT_LOSS_LIMIT = 30;

/** 行情接口单次最多返回的日K根数（现有 sources 上限） */
export const TRAINING_MAX_BARS = 500;

/** 起始日之前保留并展示的交易日数（同时满足 MA8 预热） */
export const TRAINING_LEAD_BARS = 60;

/** 可选训练区间长度 */
export const TRAINING_MIN_DAYS = 20;
export const TRAINING_MAX_DAYS = 60;

/** 条件单可选有效期（交易日），0 = 训练结束前有效 */
export const TRAINING_VALID_DAYS_OPTIONS = [1, 3, 5, 10, 0];

/** 一笔成交的最小单位（A 股 1 手） */
export const TRAINING_LOT_SIZE = 100;

/**
 * 网格最小密度：与参考产品一致，股票 0.01 元、ETF/可转债 0.001 元
 * 实际值由 priceDigitsOf(证券代码) 换算：1 / 10^位数，见 training.service.buildOrderPayload
 */
export const TRAINING_GRID_MIN_STEP_PCT = 0.1;
export const TRAINING_GRID_MAX_STEP_PCT = 50;

/** 单日最多跨越的网格数：防止百分比网格在极端行情下无限循环 */
export const TRAINING_GRID_MAX_CROSS = 50;

/** 反弹买入的反弹幅度范围（%）：低于下限无法覆盖最小价差，高于上限基本不会触发 */
export const TRAINING_BOUNCE_MIN_PCT = 0.1;
export const TRAINING_BOUNCE_MAX_PCT = 50;

/** 回落卖出的累计回落幅度范围（%）：与反弹买入镜像 */
export const TRAINING_PULLBACK_MIN_PCT = 0.1;
export const TRAINING_PULLBACK_MAX_PCT = 50;

/** 止盈/止损百分比上限 */
export const TRAINING_TP_PCT_MAX = 100;

/** 有效期限快捷档位（交易日）：1日 / 1周 / 1个月 / 训练结束前 */
export const TRAINING_PERIOD_PRESETS = [1, 5, 20, 0] as const;

/** 条件单延期可选交易日（与前端下拉档位一致） */
export const TRAINING_EXTEND_DAYS_OPTIONS = [1, 3, 5, 10];

/**
 * 条件单可循环执行的模式（大小写兼容 training 的 grid 与做T的 GRID）
 *
 * 规则：仅网格支持多次循环，其余模式一律单次执行（触发并完成一次后结束）。
 * 引擎、建单服务、做T参数归一化都从这里取，避免多处各写一份字符串判断。
 */
export function isLoopableConditionMode(mode: string | null | undefined): boolean {
  return String(mode ?? '').toLowerCase() === 'grid';
}

/** 网格不限成交次数：引擎与落库统一用 0 表示（不按成交次数结束） */
export const CONDITION_ORDER_UNLIMITED_FILLS = 0;

/** 盈亏持平判定容差（元） */
export const TRAINING_FLAT_TOLERANCE = 0.005;

/** 条件单模式中文名（日志/错误提示用） */
export const TRAINING_MODE_LABEL: Record<string, string> = {
  grid: '网格条件单',
  tp_sl: '止盈止损',
  pullback_sell: '回落卖出',
  dip_buy: '反弹买入',
  rise_sell: '上涨卖出',
};
