/**
 * 日内做T 常量与默认口径（唯一事实来源）
 *
 * 为什么集中在此：
 *   - 费率/阈值既写入 sys_configs（可被设置在页面修改），又作为后端默认值兜底；
 *     默认值只允许存在这一份，避免「迁移 SQL 一套、代码一套」的漂移；
 *   - 方向/腿/状态等枚举被 schema、算价内核、校验、接口共用，集中定义避免字符串拼写不一致。
 *
 * P0 口径冻结（见《do-t-p0-task-breakdown.md》3.1–3.3）：
 *   - 反T（SELL_FIRST）：首腿卖出、第二腿买入，不亏/目标价向下取整到 tick；
 *   - 正T（BUY_FIRST）：首腿买入、第二腿卖出，不亏/目标价向上取整到 tick。
 */

/** 配置分组（sys_configs.config_group） */
export const DOT_CONFIG_GROUP = 'do_t';

/** 方向：反T=先卖后买；正T=先买后卖 */
export const DOT_DIRECTION = {
  SELL_FIRST: 'SELL_FIRST',
  BUY_FIRST: 'BUY_FIRST',
} as const;
export type DoTDirection = (typeof DOT_DIRECTION)[keyof typeof DOT_DIRECTION];

/** 买卖方向 */
export const DOT_SIDE = {
  BUY: 'BUY',
  SELL: 'SELL',
} as const;
export type DoTSide = (typeof DOT_SIDE)[keyof typeof DOT_SIDE];

/** 腿：首腿 / 第二腿 */
export const DOT_LEG = {
  OPEN: 'OPEN',
  CLOSE: 'CLOSE',
} as const;
export type DoTLeg = (typeof DOT_LEG)[keyof typeof DOT_LEG];

/** 记录状态（P0 不自动 EXPIRED，跨日仍为 OPEN/PARTIAL，P1 再补懒结算） */
export const DOT_STATUS = {
  OPEN: 'OPEN',
  PARTIAL: 'PARTIAL',
  FILLED: 'FILLED',
  ABANDONED: 'ABANDONED',
  EXPIRED: 'EXPIRED',
} as const;
export type DoTStatus = (typeof DOT_STATUS)[keyof typeof DOT_STATUS];

/** 目标口径 */
export const DOT_TARGET_MODE = {
  RATE: 'RATE',
  AMOUNT: 'AMOUNT',
} as const;
export type DoTTargetMode = (typeof DOT_TARGET_MODE)[keyof typeof DOT_TARGET_MODE];

/**
 * 做T条件单（聊天回复或训练条件单带入，空=不设条件）
 * 只做记录与展示，不参与首腿算价与风控；模式与字段口径对齐股感训练条件单。
 */
export const DOT_TRIGGER_MODE = {
  DIP_BUY: 'DIP_BUY',
  PULLBACK_SELL: 'PULLBACK_SELL',
  RISE_SELL: 'RISE_SELL',
  GRID: 'GRID',
  TP_SL: 'TP_SL',
} as const;
export type DoTTriggerMode = (typeof DOT_TRIGGER_MODE)[keyof typeof DOT_TRIGGER_MODE];

/** 条件单模式 → 中文文案（与股感训练 TRAINING_MODES 一致） */
export const DOT_TRIGGER_MODE_LABEL: Record<DoTTriggerMode, string> = {
  DIP_BUY: '反弹买入',
  PULLBACK_SELL: '回落卖出',
  RISE_SELL: '上涨卖出',
  GRID: '网格',
  TP_SL: '止盈止损',
};

/** 条件单最小交易单位：股票/ETF 100 股，可转债 10 张 */
export const DOT_LOT_BY_SECURITY: Record<DoTSecurityType, number> = {
  STOCK: 100,
  ETF: 100,
  CB: 10,
};

/** 条件单标记状态（4 值枚举，批量标记整批事务） */
export const DOT_CONDITION_ORDER_STATUS = {
  NONE: 'NONE',
  PENDING: 'PENDING',
  PLACED: 'PLACED',
  CANCELLED: 'CANCELLED',
} as const;
export type DoTConditionOrderStatus =
  (typeof DOT_CONDITION_ORDER_STATUS)[keyof typeof DOT_CONDITION_ORDER_STATUS];

/** 证券类型（决定印花税/过户费是否适用） */
export const DOT_SECURITY_TYPES = ['STOCK', 'ETF', 'CB'] as const;
export type DoTSecurityType = (typeof DOT_SECURITY_TYPES)[number];

/**
 * 最小价位（tick）
 * STOCK 0.01；ETF/可转债 0.001（与前端 getPriceDigits 口径一致）。
 * 注意：数据库价格列统一 DECIMAL(10,3)，按类型 tick 取整在算价内核里完成。
 */
export const DOT_TICK_BY_SECURITY: Record<DoTSecurityType, number> = {
  STOCK: 0.01,
  ETF: 0.001,
  CB: 0.001,
};

/** 幂等键中的价格固定 3 位小数（与 DB 价格列精度一致） */
export const DOT_IDEMPOTENCY_PRICE_DIGITS = 3;

/** 聊天批量登记单次上限（一次事务最多写 N 笔；超过明确提示，不静默截断） */
export const DOT_BATCH_MAX_RECORDS = 10;

/** 按证券类型取 tick */
export function tickOf(securityType: DoTSecurityType): number {
  return DOT_TICK_BY_SECURITY[securityType] ?? DOT_TICK_BY_SECURITY.STOCK;
}

/** 方向 → 首腿买卖方向（反T 先卖、正T 先买） */
export function openSideOf(direction: DoTDirection): DoTSide {
  return direction === DOT_DIRECTION.BUY_FIRST ? DOT_SIDE.BUY : DOT_SIDE.SELL;
}

/** 方向 → 第二腿买卖方向（与首腿相反） */
export function closeSideOf(direction: DoTDirection): DoTSide {
  return direction === DOT_DIRECTION.BUY_FIRST ? DOT_SIDE.SELL : DOT_SIDE.BUY;
}

/** 费用参数（金额单位：元；费率均为小数，如 0.00025） */
export interface DoTFeeParams {
  commissionRate: number;
  minCommission: number;
  stampTaxRate: number;
  transferFeeRate: number;
  otherFeeRate: number;
}

/**
 * P0 默认费用参数（与迁移 158 的 sys_configs 默认值必须一致）。
 * 若券商实收经手费，可把其并入 otherFeeRate。
 */
export const DOT_FEE_DEFAULTS: DoTFeeParams = {
  commissionRate: 0.00025,
  minCommission: 5,
  stampTaxRate: 0.0005,
  transferFeeRate: 0.00001,
  otherFeeRate: 0,
};

/** 其余阈值默认值（P0 只用于登记硬校验与展示口径） */
export const DOT_THRESHOLD_DEFAULTS = {
  /** 单边滑点安全垫（只参与「值得做」判断，不参与不亏价） */
  slippageRate: 0.001,
  /** 默认目标收益率（占首腿成交额） */
  targetRateDefault: 0.005,
  /** 反T 单次卖出占持仓上限 */
  maxSellRatio: 0.3,
  /** 正T 买入后单股仓位上限（按总持仓市值估算） */
  maxPositionRatio: 0.4,
  /** 正T 买入后现金预留比例 */
  cashReserveRatio: 0.1,
  /** 做T 监听名单上限（只存「准备做T」的股票，不含做T记录本身） */
  watchMax: 50,
} as const;

/**
 * 做T 监听优先级（P0 只落数据，不实际拉行情）
 *
 *   1. 已有做T 记录（OPEN/PARTIAL）—— P0 最高，盘中必须闭环
 *   2. 做T 监听名单（do_t_watch_stocks）—— P1 调度器轮询的候选集合
 *   3. 自选 / 板块 —— P2，仅在行情额度空闲时取价
 *
 * 数值越小优先级越高；P1 的 quoteScheduler 按此顺序截断到市场监听上限。
 */
export const DOT_WATCH_PRIORITY = {
  RECORD: 1,
  WATCH: 2,
  POOL: 3,
} as const;

/** 监听名单默认上限（与迁移 159 的 sys_configs 默认值必须一致） */
export const DOT_WATCH_MAX_DEFAULT = 50;

/** 监听档位（添加监听时必选；到期时刻统一收敛到收盘） */
export const DOT_MONITOR_DURATIONS = ['DAY', 'WEEK', 'MONTH'] as const;
export type DoTMonitorDuration = (typeof DOT_MONITOR_DURATIONS)[number];

/** 到期收敛时刻默认值（HH:mm，与迁移 160 的 do_t_watch_close_time 必须一致） */
export const DOT_WATCH_CLOSE_TIME_DEFAULT = '15:00';

/** 「1周」按交易日计数的默认天数（与迁移 160 的 do_t_watch_week_trading_days 必须一致） */
export const DOT_WATCH_WEEK_TRADING_DAYS_DEFAULT = 5;

/** 监听状态（只两态：主动不看=移除软删，不引入 STOPPED） */
export const DOT_WATCH_STATUS = {
  ACTIVE: 'ACTIVE',
  EXPIRED: 'EXPIRED',
} as const;
export type DoTWatchStatus = (typeof DOT_WATCH_STATUS)[keyof typeof DOT_WATCH_STATUS];

/**
 * 统一列表「类型」：做T 记录 / 监听股票
 * 用途：GET /do-t/entries 的 entryType 过滤与统一投影。
 */
export const DOT_ENTRY_TYPE = {
  ALL: 'ALL',
  RECORD: 'RECORD',
  WATCH: 'WATCH',
} as const;
export type DoTEntryType = (typeof DOT_ENTRY_TYPE)[keyof typeof DOT_ENTRY_TYPE];

/**
 * 统一列表「状态」（跨两张表映射，前端只维护这一套文案）
 *   RECORD：OPEN/PARTIAL + 方向 → PENDING_BUY / PENDING_SELL；FILLED；ABANDONED；EXPIRED
 *   WATCH ：ACTIVE 且未到期 → MONITORING；到期/已标记 → EXPIRED
 */
export const DOT_ENTRY_STATUS = {
  PENDING_BUY: 'PENDING_BUY',
  PENDING_SELL: 'PENDING_SELL',
  FILLED: 'FILLED',
  ABANDONED: 'ABANDONED',
  MONITORING: 'MONITORING',
  EXPIRED: 'EXPIRED',
} as const;
export type DoTEntryStatus = (typeof DOT_ENTRY_STATUS)[keyof typeof DOT_ENTRY_STATUS];

/** 统一状态文案（后端 statusLabel 与前端常量保持同一份口径） */
export const DOT_ENTRY_STATUS_LABEL: Record<DoTEntryStatus, string> = {
  PENDING_BUY: '待回买',
  PENDING_SELL: '待回卖',
  FILLED: '已完成',
  ABANDONED: '已结束',
  MONITORING: '监控中',
  EXPIRED: '已过期',
};

/** 统一列表状态 → 允许的筛选集合（按类型收敛） */
export const DOT_ENTRY_STATUS_BY_TYPE: Record<'RECORD' | 'WATCH', DoTEntryStatus[]> = {
  RECORD: ['PENDING_BUY', 'PENDING_SELL', 'FILLED', 'ABANDONED', 'EXPIRED'],
  WATCH: ['MONITORING', 'EXPIRED'],
};

/**
 * 提醒触发条件（intraday_t_alerts.condition）
 *   ENTER_ZONE        进入建议回买/回卖区（warning）
 *   BELOW_SUGGEST     反T：跌破建议回买下限（info）
 *   ABOVE_SUGGEST     正T：冲过建议回卖上限（info）
 *   LATE_DECISION     14:45 仍未完成（danger）
 *   SUITABILITY_FLIP  适合度反转（warning，P2 规则引擎落地后启用）
 *   KEY_PRICE_BREAK   监听名单现价到达目标买入价（info，无 record_id）
 *   DIVERGENCE_TOP    上涨中 MACD/量能顶背离（warning，可能是价格变动节点）
 *   DIVERGENCE_BOTTOM 下跌中 MACD/量能底背离（info，可能是价格变动节点）
 */
export const DOT_ALERT_CONDITION = {
  ENTER_ZONE: 'ENTER_ZONE',
  BELOW_SUGGEST: 'BELOW_SUGGEST',
  ABOVE_SUGGEST: 'ABOVE_SUGGEST',
  LATE_DECISION: 'LATE_DECISION',
  SUITABILITY_FLIP: 'SUITABILITY_FLIP',
  KEY_PRICE_BREAK: 'KEY_PRICE_BREAK',
  DIVERGENCE_TOP: 'DIVERGENCE_TOP',
  DIVERGENCE_BOTTOM: 'DIVERGENCE_BOTTOM',
} as const;
export type DoTAlertCondition = (typeof DOT_ALERT_CONDITION)[keyof typeof DOT_ALERT_CONDITION];

/** 提醒级别（同 tick 多条件命中时 danger > warning > info 只下发最高一条） */
export const DOT_ALERT_LEVEL = {
  DANGER: 'danger',
  WARNING: 'warning',
  INFO: 'info',
} as const;
export type DoTAlertLevel = (typeof DOT_ALERT_LEVEL)[keyof typeof DOT_ALERT_LEVEL];

/** 级别排序权重（数值越大越优先下发） */
export const DOT_ALERT_LEVEL_WEIGHT: Record<DoTAlertLevel, number> = {
  danger: 3,
  warning: 2,
  info: 1,
};

/** 提醒与调度默认值（与迁移 161 的 sys_configs 默认值必须一致） */
export const DOT_ALERT_DEFAULTS = {
  /** 尾盘决策提示时点（HH:mm，两方向共用） */
  lateTime: '14:45',
  /** 常规行情检查间隔（秒） */
  intervalSec: 15,
  /** 开盘前 15 分钟降噪间隔（秒） */
  openIntervalSec: 30,
  /** 尾盘 14:45 后提速间隔（秒） */
  closeIntervalSec: 10,
  /** 同条件冷却（分钟，与去重键 10 分钟时间桶同源） */
  cooldownMin: 10,
  /** 同股同条件每日提醒上限 */
  maxPerCondition: 3,
  /** 「暂时静音」默认时长（分钟） */
  muteMin: 30,
  /** 去重价格桶：以阈值价为基准按 0.5% 分桶 */
  priceBucketPct: 0.005,
  /** 去重时间桶（分钟） */
  timeBucketMin: 10,
  /** 行情超过该秒数未更新视为 stale，不触发任何提醒 */
  staleSec: 90,
  /** quoteScheduler 行情缓存 TTL（秒，同一代码 5s 内只发一次请求） */
  quoteTtlSec: 5,
  /** 单次批量取价上限（超出按优先级截断） */
  quoteBatchSize: 50,
  /** 单代码连续取价失败多少次后进入退避 */
  quoteFailThreshold: 3,
  /** 取价失败退避时长（秒） */
  quoteBackoffSec: 60,
} as const;

/** 监听名单目标价提醒的文案级别（参考级，不干扰未平仓做T 的高优提醒） */
export const DOT_WATCH_ALERT_LEVEL: DoTAlertLevel = DOT_ALERT_LEVEL.INFO;

/**
 * 监听行情（涨跌对比 + 动态取价频率 + MACD/量能背离）默认参数
 * 为什么集中在此：doTWatchQuoteService 的动态频率与背离阈值需统一口径，避免散落魔法数。
 */
export const DO_T_WATCH_QUOTE_DEFAULTS = {
  /** 默认取价间隔（秒） */
  defaultIntervalSec: 30,
  /** 取价间隔下限（秒，与 quoteScheduler TTL 对齐，低于 5s 无意义） */
  minIntervalSec: 5,
  /** 取价间隔上限（秒） */
  maxIntervalSec: 60,
  /** 加速阈值：相邻两次取价 |涨跌幅| ≥ 该值（%）时缩短取价间隔 */
  acceleratePct: 0.3,
  /** 活跃档：|涨跌幅| 处于 [calmPct, acceleratePct) 时固定为该间隔（秒） */
  activeIntervalSec: 15,
  /** 缓和阈值：|涨跌幅| < 该值（%）时拉长取价间隔 */
  calmPct: 0.1,
  /** 加速时间隔衰减系数（intervalSec *= 该系数） */
  accelerateFactor: 0.5,
  /** 缓和时间隔增长系数（intervalSec *= 该系数） */
  calmFactor: 1.5,
  /** tick 聚合分钟K 保留根数（约 1 小时，覆盖 MACD(12,26,9) 预热） */
  minuteBarKeep: 60,
  /** MACD 判定所需最少分钟K 根数（26+9 预热） */
  macdMinBars: 35,
  /** 背离判定的回看窗口（根）：价格创近 N 根新高/新低才参与背离比较 */
  divergenceLookback: 10,
  /** 背离提醒冷却（分钟，独立于目标价的 10min） */
  divergenceCooldownMin: 30,
} as const;

/**
 * 18 项配置的 key / 默认值 / 展示名 / 说明。
 * 用途：迁移 158（费率/阈值 10 项）、159（名单上限）、160（监听时段 2 项）、
 *       161（尾盘时点 + 提醒/调度 4 项）落库、settings 接口返回默认值、迁移脚本校验。
 */
export const DOT_CONFIG_DEFINITIONS = [
  {
    key: 'do_t_commission_rate',
    defaultValue: '0.00025',
    name: '做T佣金率',
    description: '佣金率（万 2.5），按单边成交额计，低于最低佣金时取最低佣金',
  },
  {
    key: 'do_t_min_commission',
    defaultValue: '5',
    name: '做T最低佣金',
    description: '单笔最低佣金（元），小额单子会被最低佣金摊薄',
  },
  {
    key: 'do_t_stamp_tax_rate',
    defaultValue: '0.0005',
    name: '做T印花税率',
    description: '印花税（仅卖出、仅 STOCK；ETF/可转债免）',
  },
  {
    key: 'do_t_transfer_fee_rate',
    defaultValue: '0.00001',
    name: '做T过户费率',
    description: '过户费（仅 STOCK，买卖双边）',
  },
  {
    key: 'do_t_other_fee_rate',
    defaultValue: '0',
    name: '做T其它费率',
    description: '其它费用（规费/经手费等），默认 0',
  },
  {
    key: 'do_t_slippage_rate',
    defaultValue: '0.001',
    name: '做T滑点假设',
    description: '单边滑点安全垫（0.1%），只参与「值得做」判断与展示，不参与不亏价',
  },
  {
    key: 'do_t_target_rate_default',
    defaultValue: '0.005',
    name: '做T默认目标收益率',
    description: '默认目标收益率（0.5%，占首腿成交额）',
  },
  {
    key: 'do_t_max_sell_ratio',
    defaultValue: '0.3',
    name: '反T单次卖出上限',
    description: '反T 单次卖出数量占总持仓上限（30%）',
  },
  {
    key: 'do_t_max_position_ratio',
    defaultValue: '0.4',
    name: '正T买入后仓位上限',
    description: '正T 买入后单股持仓市值占总持仓市值上限（40%）',
  },
  {
    key: 'do_t_cash_reserve_ratio',
    defaultValue: '0.1',
    name: '正T现金预留比例',
    description: '正T 买入后至少保留的现金比例（10%，防打光子弹）',
  },
  {
    key: 'do_t_watch_max',
    defaultValue: '50',
    name: '做T监听名单上限',
    description: '单个用户做T监听名单的最大股票数（超出按业务错误拒绝；只计未过期）',
  },
  {
    key: 'do_t_watch_close_time',
    defaultValue: '15:00',
    name: '做T监听到期时刻',
    description: '监听名单 1天/1周/1个月 到期的统一收敛时刻（交易日收盘）',
  },
  {
    key: 'do_t_watch_week_trading_days',
    defaultValue: '5',
    name: '做T监听1周交易日数',
    description: '「1周」档按交易日计算的天数（默认 5 个交易日）',
  },
  {
    key: 'do_t_late_time',
    defaultValue: '14:45',
    name: '做T尾盘决策提示时点',
    description: '尾盘决策提醒时点（HH:mm），两方向共用；此时仍未平仓触发 LATE_DECISION',
  },
  {
    key: 'do_t_alert_interval_sec',
    defaultValue: '15',
    name: '做T行情检查间隔(秒)',
    description: '未完成做T股票的行情检查间隔（秒），尾盘 14:45 后自动提速到 10s',
  },
  {
    key: 'do_t_alert_cooldown_min',
    defaultValue: '10',
    name: '做T同条件提醒冷却(分钟)',
    description: '同股同条件提醒冷却时间（分钟），冷却期内不重复弹窗',
  },
  {
    key: 'do_t_alert_max_per_condition',
    defaultValue: '3',
    name: '做T同条件每日提醒上限',
    description: '同股同条件每个交易日最多提醒次数，达到上限当日静默',
  },
  {
    key: 'do_t_alert_mute_min',
    defaultValue: '30',
    name: '做T提醒默认静音时长(分钟)',
    description: '用户点击「暂时静音」时的默认静音时长（分钟），期间只入库不下发',
  },
  {
    key: 'do_t_expire_default_days',
    defaultValue: '1',
    name: '做T默认有效期(交易日)',
    description: '做T记录未填有效期时采用。到期后不再冲减持股差额，逾期部分会转为「欠仓」提示清理',
  },
  {
    key: 'do_t_expire_max_days',
    defaultValue: '10',
    name: '做T最长挂账(交易日)',
    description: '有效期选「长期有效」时的兜底上限，防止僵尸记录永久挂账、掩盖真实持仓变动',
  },
  {
    key: 'do_t_expire_enabled',
    defaultValue: 'true',
    name: '做T有效期收敛开关',
    description: '关闭后回退旧口径（所有未完成记录都参与差额冲减），仅在口径异常时紧急使用',
  },
] as const;

/** key → 默认值，便于 settings 接口区分「DB 值 / 默认值」 */
export const DOT_CONFIG_DEFAULT_MAP: Record<string, string> = Object.fromEntries(
  DOT_CONFIG_DEFINITIONS.map((item) => [item.key, item.defaultValue]),
);
