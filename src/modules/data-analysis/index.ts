/**
 * 数据分析模块 — 门面入口
 *
 * 业务方统一从这里获取分析能力：
 *   dataAnalysis.strategy.analyze — 战法权威信号
 *   dataAnalysis.trend.analyze    — 趋势分析（MA3/MA8）
 *   dataAnalysis.ai.model / mode / skill — 大模型 / AI 模式 / AI 技能管理
 *
 * 所有分析方法统一返回 AnalysisResult<T>，以 success 字段区分成功/失败。
 */

import { strategyProvider } from './providers/strategy.provider.js';
import { trendProvider } from './providers/trend.provider.js';
import { ai } from './ai/index.js';

export const dataAnalysis = {
  strategy: strategyProvider,
  trend: trendProvider,
  ai,
};

export type {
  AnalysisResult,
  StrategyAnalysisQuery,
  TrendAnalysisQuery,
  TrendResult,
} from './types.js';
export type { StrategySignals } from '../../services/strategyIndicator.service.js';