/**
 * 数据分析模块 — 趋势分析适配器
 *
 * 经 dataFetch.kline 门面拉日K + utils/techIndicators.calcMa3Ma8 计算 MA3/MA8，
 * 输出标准化趋势结果。口径与 boardMa38Score.calcMa3Ma8 一致（MA3/MA8 简单移动平均，
 * 金叉即 MA3 上穿 MA8）。
 */

import { dataFetch } from '../../data-fetch/index.js';
import { calcMa3Ma8 } from '../../../utils/techIndicators.js';
import type { AnalysisResult, TrendAnalysisQuery, TrendResult } from '../types.js';

function ok<T>(data: T, analyzer: string): AnalysisResult<T> {
  return { success: true, data, analyzer, analyzedAt: new Date().toISOString() };
}

function fail<T = never>(analyzer: string, message: string): AnalysisResult<T> {
  return { success: false, data: null, analyzer, analyzedAt: new Date().toISOString(), message };
}

/** 末位有效值：从数组末尾往前取第一个非空值及其索引 */
function lastValid(arr: Array<number | null>): { value: number; index: number } | null {
  for (let i = arr.length - 1; i >= 0; i--) {
    const v = arr[i];
    if (v != null && Number.isFinite(v)) return { value: v, index: i };
  }
  return null;
}

export const trendProvider = {
  async analyze(query: TrendAnalysisQuery): Promise<AnalysisResult<TrendResult>> {
    const analyzer = 'trend-ma3ma8';
    try {
      const code = String(query?.code ?? '').trim();
      if (!/^\d{6}$/.test(code)) return fail(analyzer, `无效证券代码: ${code}`);
      const limit = Number(query?.limit) || 120;

      // 统一走 dataFetch.kline 门面（失败/空K线解包为 []，交由下方守卫判定）
      const res = await dataFetch.kline.getDaily({ code, limit });
      const rows = res.success ? res.data : [];
      if (!Array.isArray(rows) || rows.length < 8) return fail(analyzer, `K线数据不足: ${code}`);

      const { ma3, ma8 } = calcMa3Ma8(rows);
      const curMa3 = lastValid(ma3);
      const curMa8 = lastValid(ma8);
      if (!curMa3 || !curMa8) return fail(analyzer, `均线数据不足: ${code}`);

      // MA3 vs MA8 多空关系（口径同 boardMa38Score）
      const cross: TrendResult['cross'] =
        curMa3.value > curMa8.value ? 'golden' : curMa3.value < curMa8.value ? 'death' : 'none';

      // 连续趋势天数：按收盘价序列从末尾向前统计（连涨/连跌），不足判定为 0
      const closes = rows.map((r) => Number(r.close)).filter((v) => Number.isFinite(v));
      let days = 0;
      if (closes.length > 1) {
        const last = closes[closes.length - 1];
        const delta = last >= closes[closes.length - 2] ? 1 : -1; // 末根相对前一根方向
        days = 1;
        for (let i = closes.length - 1; i >= 1; i--) {
          const diff = closes[i] - closes[i - 1];
          const sign = diff > 0 ? 1 : diff < 0 ? -1 : 0;
          if (sign === delta) days++;
          else break;
        }
      }

      const type: TrendResult['type'] = cross === 'golden' ? 'up' : cross === 'death' ? 'down' : days >= 3 ? 'flat' : 'none';

      const data: TrendResult = {
        type,
        days,
        ma3: Number(curMa3.value.toFixed(4)),
        ma8: Number(curMa8.value.toFixed(4)),
        cross,
        close: Number(closes[closes.length - 1] ?? null),
      };
      return ok(data, analyzer);
    } catch (e: any) {
      return fail(analyzer, e?.message || '趋势分析失败');
    }
  },
};