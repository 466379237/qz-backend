/**
 * 数据分析模块 — 价格趋势判定（连涨/连跌/横盘）纯内核
 *
 * 从 snapshot.service 的 analyzePriceTrend 抽取的纯计算内核：
 * 输入「价格序列（升序） + 横盘振幅阈值」，输出趋势类型与天数，无 DB/无外部依赖，可单测。
 * 数据/阈值配置的读取仍由调用方负责，此 provider 只做确定性的趋势判定。
 */

import type { AnalysisResult, PriceTrendResult } from '../types.js';

function ok(other: PriceTrendResult, analyzer: string): AnalysisResult<PriceTrendResult> {
  return { success: true, data: other, analyzer, analyzedAt: new Date().toISOString() };
}

function fail(analyzer: string, message: string): AnalysisResult<PriceTrendResult> {
  return { success: false, data: null, analyzer, analyzedAt: new Date().toISOString(), message };
}

/**
 * 判定一段「升序」价格序列的趋势（末尾为最新价）
 * 语义与 snapshot.analyzePriceTrend 完全一致：
 *  - 连涨：从末尾连续后一个>前一个，≥2 次
 *  - 连跌：从末尾连续后一个<前一个，≥2 次
 *  - 横盘：从末尾往前累计窗口振幅 (max-min)/min*100 ≤ flatThreshold，≥3 天
 *  - 其他：无
 */
export function detectPriceTrend(prices: Array<number>, flatThreshold = 4): PriceTrendResult {
  const list = Array.isArray(prices) ? prices.map(Number).filter((v) => Number.isFinite(v)) : [];
  if (list.length === 0) {
    return { trendType: '无', trendDays: 0 };
  }
  if (list.length === 1) {
    return { trendType: '无', trendDays: 0 };
  }

  // 1. 连涨（连续后一>前一）
  let upDays = 0;
  for (let i = list.length - 1; i > 0; i--) {
    if (list[i] > list[i - 1]) upDays++;
    else break;
  }
  if (upDays >= 2) return { trendType: '连涨', trendDays: upDays };

  // 2. 连跌（连续后一<前一）
  let downDays = 0;
  for (let i = list.length - 1; i > 0; i--) {
    if (list[i] < list[i - 1]) downDays++;
    else break;
  }
  if (downDays >= 2) return { trendType: '连跌', trendDays: downDays };

  // 3. 横盘（窗口振幅 ≤ 阈值，≥3 天）
  let flatDays = 1;
  for (let i = list.length - 1; i > 0; i--) {
    const window = list.slice(i - 1);
    const max = Math.max(...window);
    const min = Math.min(...window);
    if (min > 0 && ((max - min) / min) * 100 <= flatThreshold) flatDays++;
    else break;
  }
  if (flatDays >= 3) return { trendType: '横盘', trendDays: flatDays };

  return { trendType: '无', trendDays: 0 };
}

/** 门面方法：包裹纯内核，返回统一 AnalysisResult */
export const priceTrendProvider = {
  analyze(prices: Array<number>, flatThreshold = 4): AnalysisResult<PriceTrendResult> {
    const analyzer = 'priceTrend';
    try {
      const result = detectPriceTrend(prices, flatThreshold);
      return ok(result, analyzer);
    } catch (e: any) {
      return fail(analyzer, e?.message || '趋势判定失败');
    }
  },
};