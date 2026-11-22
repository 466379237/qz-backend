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

/** 起始日之前额外保留的交易日数（算 MA8 用） */
export const TRAINING_LEAD_BARS = 8;

/** 可选训练区间长度 */
export const TRAINING_MIN_DAYS = 20;
export const TRAINING_MAX_DAYS = 60;

/** 条件单可选有效期（交易日），0 = 训练结束前有效 */
export const TRAINING_VALID_DAYS_OPTIONS = [1, 3, 5, 10, 0];

/** 一笔成交的最小单位（A 股 1 手） */
export const TRAINING_LOT_SIZE = 100;

/** 盈亏持平判定容差（元） */
export const TRAINING_FLAT_TOLERANCE = 0.005;

/** 六种模式的中文名（仅日志/错误提示用） */
export const TRAINING_MODE_LABEL: Record<string, string> = {
  grid: '网格条件单',
  tp_sl: '止盈止损',
  dip_buy: '下跌买入',
  rise_sell: '上涨卖出',
  time: '时间条件单',
  daily_change: '日涨跌幅',
};
