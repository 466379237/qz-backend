/**
 * 股感训练 — 后端类型定义
 *
 * 独立于 src/types/index.ts（与 types/doT.ts 同款）：本模块类型量大且只在
 * training 的 service/controller/engine 之间流转，放大文件会污染公共类型桶。
 */

/** 条件单模式（pullback_sell 为新增的回落卖出，与 dip_buy 镜像） */
export type TrainingMode = 'grid' | 'tp_sl' | 'pullback_sell' | 'dip_buy' | 'rise_sell';

/** 买卖方向（grid 为 both） */
export type TrainingSide = 'buy' | 'sell' | 'both';

/** 条件单状态机（见方案 §7.3） */
export type TrainingOrderStatus =
  | 'pending'
  | 'working'
  | 'filled'
  | 'completed'
  | 'expired'
  | 'rejected'
  | 'cancelled'
  | 'terminated';

/** 条件单重复策略 */
export type TrainingRepeatPolicy = 'once' | 'repeat';

/** 同日高低点冲突策略（日线无法判断先后） */
export type TrainingSameBarPolicy = 'skip' | 'buy_first' | 'sell_first';

/** 成交价口径 */
export type TrainingPricePoint = 'open' | 'close';

/** 网格涨跌类型：按价格差 / 按百分比 / 按日涨跌幅 */
export type TrainingGridStepType = 'price' | 'pct' | 'dayPct';

/** 网格条件单参数（存 trigger_params_json） */
export interface TrainingGridParams {
  stepType: TrainingGridStepType;
  /** price 模式为“元”，pct/dayPct 模式为“%”；旧订单兜底用 */
  stepValue: number;
  basePrice: number;
  lower: number;
  upper: number;
  /** 价格一次性跨越 n 格时，是否按 n 倍增加委托量 */
  multipleOrder: boolean;
  /** 股价每涨：上涨一格幅度，触发卖出（新增，缺省回退 stepValue） */
  riseStepValue?: number;
  /** 股价每跌：下跌一格幅度，触发买入（新增，缺省回退 stepValue） */
  fallStepValue?: number;
  /** 买入/卖出数量（新增，缺省回退 qty） */
  buyQty?: number;
  sellQty?: number;
  /** 买入/卖出委托价方式：触发价 / 收盘价（新增，缺省 trigger） */
  buyPriceType?: 'trigger' | 'close';
  sellPriceType?: 'trigger' | 'close';
}

/** 止盈止损参数（新增基准价与价格口径，旧单仅 tpPct/slPct） */
export interface TrainingTpSlParams {
  basePrice?: number;
  tpMode?: 'pct' | 'price';
  tpPct?: number;
  tpPrice?: number;
  slMode?: 'pct' | 'price';
  slPct?: number;
  slPrice?: number;
  /** 止盈回落卖出：达到止盈线后转为跟踪最高价回落卖出 */
  tpTrailing?: boolean;
  /** 回落幅度（%）：达到止盈线后从最高价回落到该幅度卖出 */
  tpTrailingPct?: number;
  /** 委托价方式：触发线 / 自定义 */
  orderPriceType?: 'trigger' | 'custom';
  tpOrderPrice?: number;
  slOrderPrice?: number;
}

/** 回落卖出参数（监控最高价回落，与 dip_buy 镜像） */
export interface TrainingPullbackSellParams {
  monitorPrice: number;
  pullbackPct: number;
  priceMode?: 'trigger' | 'close';
}

/**
 * 训练用日K
 * prevClose 由建会话时按序列计算并固化，日涨跌幅模式必须按它动态算触发线
 */
export interface TrainingBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  prevClose: number;
}

/** 账户态（引擎直接按引用修改） */
export interface TrainingAccount {
  cash: number;
  position: number;
  availablePosition: number;
  reservedPosition: number;
  avgCost: number;
  realizedPnl: number;
}

/** 创建训练会话入参 */
export interface CreateTrainingSessionDto {
  stockCode: string;
  /** 区间起始交易日（必须是行情返回的交易日） */
  startDate: string;
  /** 交易日数 20/40/60 */
  days: number;
  initialCash: number;
  lossLimit: number;
}

/** 创建条件单入参（params 为模式专属参数） */
export interface CreateTrainingOrderDto {
  mode: TrainingMode;
  side?: 'buy' | 'sell';
  qty: number;
  qtyMode?: 'fixed' | 'all';
  validDays?: number;
  sameBarPolicy?: TrainingSameBarPolicy;
  repeatPolicy?: TrainingRepeatPolicy;
  maxFills?: number;
  params?: Record<string, any>;
}

/** 手动买卖入参 */
export interface ManualTradeDto {
  side: 'buy' | 'sell';
  qty: number;
}

/** 引擎内部条件单状态（与 DB 行一一对应，但用 number/boolean 便于计算） */
export interface EngineOrder {
  id: number;
  mode: TrainingMode;
  side: TrainingSide;
  qtyMode: 'fixed' | 'all';
  qty: number;
  params: Record<string, any>;
  fillPriceRule: string;
  repeatPolicy: TrainingRepeatPolicy;
  maxFills: number;
  dailyFillLimit: number;
  sameBarPolicy: TrainingSameBarPolicy;
  reservedQty: number;
  validDays: number;
  remainingDays: number;
  status: TrainingOrderStatus;
  statusReason: string;
  fills: number;
  lastFillDate: string | null;
  armed: boolean;
  /** 网格买入是否因可用资金不足暂停（暂停后卖出仍正常执行） */
  buyPaused: boolean;
  /** 最近一次暂停买入的交易日（YYYY-MM-DD） */
  buyPausedAt: string | null;
  /** 暂停买入原因 */
  buyPausedReason: string;
  /** 最近一次手动恢复买入时间（ISO） */
  buyResumedAt: string | null;
  anchorPrice: number;
  tpPrice: number;
  slPrice: number;
  targetPrice: number;
  /** 创建时的游标索引 */
  createdIndex: number;
  createdDate: string;
  createdSeq: number;
}

/** 引擎产出的成交记录（service 落 training_trade） */
export interface EngineTradeRecord {
  side: 'buy' | 'sell';
  price: number;
  qty: number;
  fee: number;
  realizedPnl: number;
  source: string;
  orderId: number | null;
}

/** 引擎产出的条件单成交明细（service 落 training_fill） */
export interface EngineFillRecord {
  orderId: number;
  side: 'buy' | 'sell';
  price: number;
  qty: number;
  fee: number;
  reason: string;
}

/** 引擎输出收集器（避免引擎直接依赖 DB） */
export interface EngineRecorder {
  onTrade(trade: EngineTradeRecord): void;
  onFill(fill: EngineFillRecord): void;
}

/** 统计口径（方案 §9） */
export interface TrainingStats {
  equity: number;
  marketValue: number;
  cum: number;
  retPct: number;
  /** 已平仓胜率 %；无卖出成交为 null */
  winRate: number | null;
  win: number;
  lose: number;
  flat: number;
  realizedPnl: number;
  maxDrawdown: number;
  fills: number;
}

/** 会话视图（所有会话类接口统一返回，前端整体替换状态） */
export interface TrainingSessionView {
  session: {
    uuid: string;
    stockCode: string;
    stockName: string;
    startDate: string;
    endDate: string;
    cursorDate: string;
    status: 'RUNNING' | 'ENDED';
    endReason: string | null;
    initialCash: number;
    lossLimit: number;
    cash: number;
    position: number;
    availablePosition: number;
    reservedPosition: number;
    avgCost: number;
  };
  bars: TrainingBar[];
  /** 起始日之前的 8 根（只用于前端算 MA8，不参与展示与撮合） */
  leadBars: TrainingBar[];
  snapshots: Array<{
    tradeDate: string;
    cash: number;
    position: number;
    availablePosition: number;
    reservedPosition: number;
    marketValue: number;
    equity: number;
    drawdown: number;
  }>;
  orders: Array<Record<string, any>>;
  trades: Array<Record<string, any>>;
  stats: TrainingStats;
  progress: { index: number; total: number };
}

/** 历史训练列表项 */
export interface TrainingSessionSummary {
  uuid: string;
  stockCode: string;
  stockName: string;
  startDate: string;
  endDate: string;
  cursorDate: string;
  status: 'RUNNING' | 'ENDED';
  endReason: string | null;
  initialCash: number;
  equity: number;
  retPct: number;
  winRate: number | null;
  createdAt: string;
}
