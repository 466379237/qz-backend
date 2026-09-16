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