/**
 * 数据获取模块 — 统一传参/返参契约
 *
 * 为外部数据获取（股票/转债/ETF/指数）提供统一信封与归一化数据，
 * 业务方只依赖本契约，不感知底层数据源切换。
 */

/** 证券类型：与 utils/securityType.classifySecurityType 一致 */
export type SecurityType = 'STOCK' | 'ETF' | 'CB';

/** 证券标识（统一入参） */
export interface SecurityRef {
  /** 6 位证券代码（股票/ETF/转债通用，如 600000 / 510300 / 113050） */
  code: string;
  /** 证券类型；缺省时由 classifySecurity(code) 自动推断 */
  type?: SecurityType;
}

/** 数据源等级：L1 权威（收盘/复盘落库）→ L4 合成兜底 */
export type DataSourceLevel = 'L1' | 'L2' | 'L3' | 'L4';

/** A 股盘中阶段（按北京时间判定） */
export type MarketPhase = 'PRE_OPEN' | 'MORNING' | 'LUNCH' | 'AFTERNOON' | 'CLOSED' | 'NON_TRADING_DAY';

/**
 * 取数层市场判断（只回传判断，不阻断取数）
 *
 * 为什么放在统一信封里：收盘后与数据过时是「是否还值得评估股市」的公共判断，
 * 放在 dataFetchOrchestrator 一处产出，避免各业务各写一份时段/新鲜度判定。
 */
export interface MarketFreshness {
  /** 当前所处阶段 */
  phase: MarketPhase;
  /** 当前是否允许盘中评估（交易日 09:30–15:00） */
  evaluationAllowed: boolean;
  /** 行情数据是否新鲜（仅实时行情判定；K 线/板块等为 null） */
  fresh: boolean | null;
  /** 不新鲜原因（fresh=false 时） */
  staleReason?: string;
}

/** 统一返参信封 */
export interface FetchResult<T> {
  success: boolean;
  data: T | null;
  /** 命中数据源 id，如 'sina-hq' | 'eastmoney-push2' | 'tencent-ifzq' */
  source: string | null;
  /** 数据源等级 */
  sourceLevel: DataSourceLevel | null;
  /** 获取时间 ISO 字符串 */
  fetchedAt: string;
  /** 失败原因（success=false 时） */
  message?: string;
  /** 工作流细分错误码（QUOTA_DAILY_EXCEEDED 等），失败时用于上层归类 */
  errorCodeName?: string | null;
  /** 取数时的市场阶段与新鲜度判断 */
  market?: MarketFreshness;
}

// ---------------- 实时行情 ----------------

export interface QuoteQuery extends SecurityRef {
  /** 超时毫秒，缺省用源注册表默认值 */
  timeoutMs?: number;
}

export interface QuoteData {
  code: string;
  name: string;
  type: SecurityType;
  price: number;
  prevClose: number;
  changePct: number;
  /** 成交量（股，统一口径；源为「手」的已 ×100） */
  volume: number;
  volumeText: string;
  dataDate: string; // YYYY-MM-DD
  dataTime: string; // HH:mm:ss
}

// ---------------- 日K线 ----------------

export interface KlineQuery extends SecurityRef {
  /** 根数，默认 120，上限 500 */
  limit?: number;
  /** 复权：'qfq' 前复权（默认）| 'none' 不复权 */
  adjust?: 'qfq' | 'none';
}

export interface KlineBar {
  date: string; // YYYY-MM-DD
  open: number;
  close: number;
  high: number;
  low: number;
  /** 成交量（手，统一口径，与现有 KlineRow 一致） */
  volume: number;
  amount: number;
}

/** 收盘价查询结果（getClose 返回） */
export interface CloseQuote {
  tradeDate: string;
  close: number;
  changePct: number | null;
  volume: number;
}

/** 门面调用时指定来源的选项（供高级/测试用；缺省走服务内部降级链） */
export interface SourceScope {
  /** 限定命中源 id；传空则允许任意源（默认） */
  sourceId?: string;
}

// ---------------- 分钟K线（股感训练分时回放） ----------------

/** 分钟K粒度（当前只落地 5m，1m 预留） */
export type MinuteGranularity = '5m' | '1m';

/**
 * 分钟K单根
 * 为什么 time 用 HH:mm 而不是完整日期：一个交易日一次请求，日期由外层 date 统一表达，
 * 前端 x 轴只需要时刻，避免每根重复携带日期字符串。
 */
export interface MinuteBar {
  /** 区间结束时刻 HH:mm（5 分钟K的 09:35 覆盖 09:30–09:35） */
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** 成交量（手，与日K口径一致） */
  volume: number;
  amount: number;
}

/** 单日分钟序列（供训练分时回放；不含未来日期，日期由调用方校验） */
export interface MinuteSeries {
  code: string;
  date: string; // YYYY-MM-DD
  granularity: MinuteGranularity;
  /** 当日开盘价（曲线基准；synthetic 时等于日K open） */
  open: number;
  /** 命中源：sina-5m / eastmoney-5m / synthetic */
  source: string;
  /** 是否为日K插值示意数据（前端需标注） */
  synthetic: boolean;
  points: MinuteBar[];
  /** 当日盘中触价提示（仅游标日计算，前端用于暂停提示；不产生成交） */
  triggers?: MinuteTriggerHint[];
}

/** 盘中触价提示（示意：成交仍以收盘撮合为准） */
export interface MinuteTriggerHint {
  orderId: number;
  mode: string;
  side: 'buy' | 'sell';
  /** 触发所在档的时刻 HH:mm */
  time: string;
  /** 触发价（条件单价线） */
  triggerPrice: number;
  /** 触发档收盘价（供 UI 对比） */
  barPrice: number;
}