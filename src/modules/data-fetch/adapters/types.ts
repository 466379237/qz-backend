/**
 * 单源数据适配器 — 统一类型
 *
 * 为什么单独抽这一层：
 *   1) 现有 provider 把「多个源的降级链」和「单个源的报文解析」揉在一起，
 *      导致源顺序无法被工作流编排；
 *   2) 拆出单源 adapter 后，工作流 tool 节点只引用 source_key，
 *      每个 adapter 只负责「一个源的一次请求 + 解析」；
 *   3) adapter 内部禁止 import 门面 / orchestrator（防递归）。
 */

/** 数据源分类（与 data_sources.category 一致） */
export type MarketDataCategory = 'QUOTE' | 'KLINE' | 'SECTOR';

/** 单源获取结果信封：失败不抛错，交给工作流 branch 降级 */
export interface SourceFetchResult<T> {
  ok: boolean;
  /** 与 data_sources.source_key 一致 */
  source: string;
  data?: T;
  /** 失败原因（ok=false 时必有） */
  error?: string;
  /** 本次请求耗时（毫秒） */
  costMs?: number;
}

/** 源级运行参数（来自 data_sources 表，节点不覆盖） */
export interface SourceRuntimeOptions {
  /** 单源超时（毫秒） */
  timeoutMs?: number;
  /** 单源重试次数（0 = 不重试） */
  retry?: number;
}

/** 实时行情快照（各源归一后的统一结构） */
export interface RealtimeQuoteSnapshot {
  code: string;
  /** 名称可能因编码乱码为空，调用方可用库表/关键词补全 */
  name: string;
  price: number;
  prevClose: number;
  changePct: number;
  /** 成交量（股） */
  volume: number;
  volumeText: string;
  /** 行情日期 YYYY-MM-DD */
  dataDate: string;
  /** 行情时间 HH:mm:ss */
  dataTime: string;
}

/** 日K单根（volume 统一为「手」口径） */
export interface KlineRowData {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
}

/** 板块K线单根（东财板块指数口径） */
export interface SectorBarData {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
}

/** 板块日收盘序列（妙想口径） */
export interface SectorCloseSeries {
  dates: string[];
  closes: number[];
}

/** 每日收盘价查询结果（K线单源口径，供 provider 组装 getClosePrice） */
export interface KlineRowsAndSource {
  rows: KlineRowData[];
  source: string;
}

/**
 * 分钟K单根 — 直接复用 data-fetch 顶层契约
 * 为什么不做第二套定义：adapter 与 provider 共用同一份字段，避免两边字段漂移。
 */
export type { MinuteBar } from '../types.js';
