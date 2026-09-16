/**
 * 数据分析模块 — 统一传参/返参契约
 *
 * 归一化指标数据、战法分析、趋势分析、大模型/AI 模式的入参与返参信封，
 * 业务方不感知底层分析器实现。
 */

import type { SecurityRef } from '../data-fetch/types.js';

/** 统一分析返参信封 */
export interface AnalysisResult<T> {
  success: boolean;
  data: T | null;
  /** 分析器标识，如 'strategy' | 'trend-ma3ma8' */
  analyzer: string;
  /** 计算时间 ISO */
  analyzedAt: string;
  message?: string;
}

// ---------------- 战法分析 ----------------

export interface StrategyAnalysisQuery {
  /** 证券标识（代码 + 可选类型） */
  security: SecurityRef;
  /** 用户 ID（回退查询 stock_pool 回跌线数值用） */
  userId: number;
  /** 固化值（如复盘 review_holdings 的警戒价/撤离价），可选 */
  opts?: { warningPrice?: any; withdrawalPrice?: any };
  /** 指定启用战法 key 列表；缺省读 strategies 表启用项（与现有行为一致） */
  strategyKeys?: string[];
  /** 复用调用方已拉取的日K（如首页自动回补），避免重复请求行情源 */
  prefetchedKlines?: any[];
}

// ---------------- 趋势分析 ----------------

export interface TrendAnalysisQuery extends SecurityRef {
  /** 计算窗口 K 线根数，默认 120 */
  limit?: number;
}

export interface TrendResult {
  /** 趋势类型：up 上涨 / down 下跌 / flat 横盘 / none 不足 */
  type: 'up' | 'down' | 'flat' | 'none';
  /** 连续趋势天数（连涨/连跌/横盘天数；不足时为 0） */
  days: number;
  /** 最新 MA3（38战法） */
  ma3: number | null;
  /** 最新 MA8（38战法） */
  ma8: number | null;
  /** MA3 相对 MA8 交叉：golden 金叉 / death 死叉 / none 无 */
  cross: 'golden' | 'death' | 'none';
  /** 最新收盘价 */
  close: number | null;
}

/** 价格趋势判定结果（连涨/连跌/横盘，纯内核输出） */
export interface PriceTrendResult {
  /** 趋势类型：连涨 / 连跌 / 横盘 / 无 */
  trendType: string;
  /** 趋势天数（连涨/连跌=连续变化次数，横盘=横盘天数；首次无历史为 0） */
  trendDays: number;
}