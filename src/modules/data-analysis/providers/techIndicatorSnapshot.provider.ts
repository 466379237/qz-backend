import { dataFetch } from '../../data-fetch/index.js';
import { logger } from '../../../utils/logger.js';
import {
  calcStockIndicators,
  calcRsi,
  calcAtr,
  calcSupertrend,
  calcVolumeStats,
  calcFibonacciLevels,
  calcSmcSnapshot,
} from '../../../utils/techIndicators.js';

/**
 * 技术指标权威快照（功能维度）共享构建器
 *
 * 复盘（review.provider）与股票测评（stockEval.provider）共用同一份取数与口径，
 * 避免两条链路各写一套导致「功能维度」展示缺失或数值不一致；
 * AI 只能基于这里的权威数值判断，禁止编造指标。
 */

/** 功能维度固定键（与前端 DIMENSION_META、复盘/测评提示词一致） */
export const FUNCTIONAL_DIMENSION_KEYS = ['trend', 'support', 'reversal', 'volatility', 'volume', 'divergence'] as const;

/** 功能维度说明（提示词用，复盘与股票测评共用一份口径） */
export const FUNCTIONAL_DIMENSION_HINT = '【指标维度说明】dimension 固定键含义与对应指标：trend=趋势方向(Supertrend/MACD/SMC市场结构)；support=支撑/阻力位(Fibonacci/BOLL/SMC供需区)；reversal=超买/超卖反转(RSI/KDJ/BOLL)；volatility=波动率/止损(ATR/BOLL/Supertrend)；volume=资金/量能验证(Volume量比)；divergence=背离判断(RSI/MACD/Volume/KDJ)。';

/** 取序列最后一个有效值（从后向前找首个非 null 数值），无则返回 null */
function lastValid(series: Array<number | null>): { value: number; index: number } | null {
  for (let i = series.length - 1; i >= 0; i--) {
    const v = series[i];
    if (v != null && Number.isFinite(v)) return { value: v, index: i };
  }
  return null;
}

/**
 * 构建单只股票的技术指标权威快照文本（BOLL/MACD/KDJ/SKDJ + RSI/ATR/Supertrend/Volume/Fibonacci/SMC）
 * 日K拉取失败或窗口不足返回空串（调用方注入占位文案，不阻断 AI）
 * @param stockCode 证券代码
 * @param limit 日K窗口（默认 120 根）
 * @returns 快照文本块（含标题），不可用时为 ''
 */
export async function buildTechIndicatorSnapshot(stockCode: string, limit = 120): Promise<string> {
  try {
    const res = await dataFetch.kline.getDaily({ code: stockCode, limit });
    const klines = res.success ? res.data : [];
    if (!Array.isArray(klines) || klines.length < 20) return '';

    const { boll, macd, kdj, skdj } = calcStockIndicators(klines);
    const rsi = calcRsi(klines);
    const atr = calcAtr(klines);
    const supertrend = calcSupertrend(klines);
    const volumeStats = calcVolumeStats(klines);
    const fib = calcFibonacciLevels(klines);
    const smc = calcSmcSnapshot(klines);
    const lines: string[] = ['【权威技术指标快照｜必须基于以下数值判断，禁止编造】'];

    // BOLL(20,2)：上/中/下轨 + 收盘价所在区间
    const upper = lastValid(boll.upper);
    const mid = lastValid(boll.mid);
    const lower = lastValid(boll.lower);
    if (upper && mid && lower) {
      const close = Number(klines[mid.index]?.close);
      let zone = '中间';
      if (Number.isFinite(close)) {
        if (close >= upper.value) zone = '突破上轨';
        else if (close >= mid.value) zone = '上轨与中轨之间';
        else if (close >= lower.value) zone = '下轨与中轨之间';
        else zone = '跌破下轨';
      }
      lines.push(
        `BOLL(20,2): 上轨=${upper.value.toFixed(2)} 中轨=${mid.value.toFixed(2)} 下轨=${lower.value.toFixed(2)}，收盘价 ${Number.isFinite(close) ? close.toFixed(2) : '?'} 位于${zone}`,
      );
    }

    // MACD(12,26,9)：DIF/DEA/柱 + 金叉/死叉状态
    const dif = lastValid(macd.dif);
    const dea = lastValid(macd.dea);
    const macdBar = lastValid(macd.macd);
    if (dif && dea) {
      const cross = dif.value >= dea.value ? 'DIF>DEA，金叉状态' : 'DIF<DEA，死叉状态';
      lines.push(
        `MACD(12,26,9): DIF=${dif.value.toFixed(3)} DEA=${dea.value.toFixed(3)} MACD柱=${macdBar ? macdBar.value.toFixed(3) : '?'}（${cross}）`,
      );
    }

    // KDJ(9,3,3)：K/D/J + 超买超卖提示
    const k = lastValid(kdj.k);
    const d = lastValid(kdj.d);
    const j = lastValid(kdj.j);
    if (k && d) {
      const extra = j ? (j.value >= 100 ? '，J值超买' : j.value <= 0 ? '，J值超卖' : '') : '';
      const cross = k.value >= d.value ? 'K>D，多头' : 'K<D，空头';
      lines.push(
        `KDJ(9,3,3): K=${k.value.toFixed(1)} D=${d.value.toFixed(1)} J=${j ? j.value.toFixed(1) : '?'}（${cross}${extra}）`,
      );
    }

    // SKDJ(9,3)：K/D + 趋势方向（保留作参考）
    const sk = lastValid(skdj.k);
    const sd = lastValid(skdj.d);
    if (sk && sd) {
      const cross = sk.value >= sd.value ? 'K>D，趋势向上' : 'K<D，趋势向下';
      lines.push(`SKDJ(9,3): K=${sk.value.toFixed(1)} D=${sd.value.toFixed(1)}（${cross}）`);
    }

    // RSI(14)：最新值 + 超买/超卖状态（>70 超买、<30 超卖）
    const rsiV = lastValid(rsi);
    if (rsiV) {
      const state = rsiV.value >= 70 ? '超买' : rsiV.value <= 30 ? '超卖' : '中性';
      lines.push(`RSI(14): ${rsiV.value.toFixed(1)}（${state}）`);
    }

    // ATR(14)：最新值 + 相对价格波动参考
    const atrV = lastValid(atr);
    if (atrV) {
      const close = Number(klines[atrV.index]?.close);
      const pct = Number.isFinite(close) && close > 0 ? (atrV.value / close) * 100 : null;
      lines.push(`ATR(14): ${atrV.value.toFixed(3)}${pct != null ? `（约 ${pct.toFixed(1)}% 波幅）` : ''}`);
    }

    // Supertrend(10,3)：最新方向 + 参考线（向上为支撑 / 向下为压力）
    const stIdx = supertrend.trend.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0);
    if (stIdx.length) {
      const i = stIdx[stIdx.length - 1];
      const t = supertrend.trend[i];
      const line = supertrend.line[i];
      const dir = t === 'up' ? '向上（趋势偏多）' : '向下（趋势偏空）';
      const lineDesc = t === 'up' ? '支撑位' : '压力位';
      lines.push(`Supertrend(10,3): ${dir}，${lineDesc}=${line != null ? line.toFixed(2) : '?'}`);
    }

    // Volume：最新量 + 5/10 日均量 + 量比（>1.5 放量、<0.7 缩量）
    if (volumeStats) {
      const ratio = volumeStats.ratio5;
      const state = ratio != null ? (ratio >= 1.5 ? '放量' : ratio <= 0.7 ? '缩量' : '平量') : '';
      lines.push(
        `Volume: 最新量=${volumeStats.volume}${volumeStats.avg5 != null ? `，5日均量=${Math.round(volumeStats.avg5)}` : ''}${ratio != null ? `，量比(较5日)=${ratio.toFixed(2)}（${state}）` : ''}`,
      );
    }

    // Fibonacci：摆动高/低 + 关键回撤位 + 收盘所在区间
    if (fib) {
      const levelStr = fib.levels.map((l) => `${(l.ratio * 100).toFixed(1)}%:${l.price.toFixed(2)}`).join(' ');
      lines.push(`Fibonacci: 波段高=${fib.swingHigh.toFixed(2)} 低=${fib.swingLow.toFixed(2)}，回撤位 ${levelStr}，收盘价${fib.zone ? `位于${fib.zone}` : ''}`);
    }

    // SMC：市场结构 + 结构突破方向 + 近端供需区
    if (smc && (smc.structure || smc.breakSide || smc.zone)) {
      const parts: string[] = [];
      if (smc.structure) parts.push(smc.structure === 'bullish' ? '市场结构偏多' : smc.structure === 'bearish' ? '市场结构偏空' : '市场结构震荡');
      if (smc.breakSide) parts.push(smc.breakSide === 'up' ? '突破近期高点' : '跌破近期低点');
      if (smc.zone) parts.push(`近端供需区 ${smc.zone.low.toFixed(2)}~${smc.zone.high.toFixed(2)}`);
      if (parts.length) lines.push(`SMC: ${parts.join('，')}`);
    }

    return lines.length > 1 ? lines.join('\n') : '';
  } catch (error: any) {
    logger.warn(`构建 ${stockCode} 技术指标快照失败: ${error?.message || error}`);
    return '';
  }
}
