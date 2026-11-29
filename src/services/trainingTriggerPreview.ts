/**
 * 盘中触价预判（只读）
 *
 * 用途：分时回放时，前端需要在「播到触价那一档」暂停并提示。
 * 但部分条件单（反弹买入/回落卖出/网格）的触发线依赖盘中滚动极值或锚点，
 * 前端无法也不应重算；这里由后端基于当日 5 分钟档一次性算出「首次触价时刻」。
 *
 * 重要边界：
 *   1) 本模块不改账户、不写库、不产生成交，仅用于 UI 提示；
 *   2) 成交仍由日线撮合的 advance() 决定，提示文案必须注明「示意」；
 *   3) 公式与 trainingEngine 保持同口径，但为避免改动撮合逻辑，此处是只读副本，
 *      engine 规则变更时必须同步本文件。
 */

import { roundPrice } from './trainingEngine.service.js';
import type { MinuteBar, MinuteTriggerHint } from '../modules/data-fetch/types.js';

export interface PreviewOrderInput {
  id: number;
  mode: string;
  side: string;
  params: Record<string, any>;
  /** 网格=基准价；反弹买入=跟踪最低价；回落卖出=跟踪最高价；0 表示尚未进入监控 */
  anchorPrice?: number | null;
  /** 反弹买入/回落卖出的监控价（engine 存在 target_price） */
  targetPrice?: number | null;
  tpPrice?: number | null;
  slPrice?: number | null;
}

/** 取数保护：非法数字直接视为不触发 */
function numOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 网格单当日买卖触发线（与 engine 的 lineOf(-1)/lineOf(1) 同口径） */
function gridLines(
  order: PreviewOrderInput,
  prevClose: number,
): { buyLine: number | null; sellLine: number | null } {
  const p = order.params || {};
  const stepType = p.stepType === 'price' ? 'price' : p.stepType === 'dayPct' ? 'dayPct' : 'pct';
  const legacyStep = Number(p.stepValue ?? p.stepPct);
  const riseStep = Number(p.riseStepValue ?? legacyStep);
  const fallStep = Number(p.fallStepValue ?? legacyStep);
  const lower = Number(p.lower);
  const upper = Number(p.upper);
  if (!(riseStep > 0) || !(fallStep > 0) || !(lower > 0) || !(upper > 0)) {
    return { buyLine: null, sellLine: null };
  }
  // 按日涨跌幅：基准价每天取上一交易日收盘价（与 engine 一致）
  const anchorBase = stepType === 'dayPct' ? prevClose : Number(order.anchorPrice);
  if (!(anchorBase > 0)) return { buyLine: null, sellLine: null };

  const buyRaw = stepType === 'price' ? anchorBase - fallStep : anchorBase * (1 - fallStep / 100);
  const sellRaw = stepType === 'price' ? anchorBase + riseStep : anchorBase * (1 + riseStep / 100);
  const buyLine = buyRaw < lower - 1e-9 ? null : buyRaw;
  const sellLine = sellRaw > upper + 1e-9 ? null : sellRaw;
  return { buyLine, sellLine };
}

function buildHint(
  orderId: number,
  mode: string,
  side: 'buy' | 'sell',
  bar: MinuteBar,
  triggerPrice: number,
  stockCode: string,
): MinuteTriggerHint {
  return {
    orderId,
    mode,
    side,
    time: bar.time,
    triggerPrice: roundPrice(triggerPrice, stockCode),
    barPrice: roundPrice(bar.close, stockCode),
  };
}

/**
 * 计算各条件单当日首次触价时刻
 * @returns 每单最多 1 条，按时间升序
 */
export function previewIntradayTriggers(
  orders: PreviewOrderInput[],
  bars: MinuteBar[],
  prevClose: number,
  stockCode: string,
): MinuteTriggerHint[] {
  if (!bars.length || !orders.length) return [];
  const hints: MinuteTriggerHint[] = [];

  for (const order of orders) {
    const p = order.params || {};

    if (order.mode === 'grid') {
      const { buyLine, sellLine } = gridLines(order, prevClose);
      const allowBuy = order.side === 'both' || order.side === 'buy';
      const allowSell = order.side === 'both' || order.side === 'sell';
      for (const bar of bars) {
        // 同档双触及按 engine 的「先买后卖」口径
        if (allowBuy && buyLine != null && bar.low <= buyLine + 1e-9) {
          hints.push(buildHint(order.id, order.mode, 'buy', bar, buyLine, stockCode));
          break;
        }
        if (allowSell && sellLine != null && bar.high >= sellLine - 1e-9) {
          hints.push(buildHint(order.id, order.mode, 'sell', bar, sellLine, stockCode));
          break;
        }
      }
      continue;
    }

    if (order.mode === 'tp_sl') {
      const sl = numOrNull(order.slPrice);
      const tp = numOrNull(order.tpPrice);
      for (const bar of bars) {
        // 同一档内止损优先（与 engine 一致）
        if (sl != null && bar.low <= sl) {
          hints.push(buildHint(order.id, order.mode, 'sell', bar, sl, stockCode));
          break;
        }
        if (tp != null && bar.high >= tp) {
          hints.push(buildHint(order.id, order.mode, 'sell', bar, tp, stockCode));
          break;
        }
      }
      continue;
    }

    if (order.mode === 'rise_sell') {
      const target = numOrNull(order.targetPrice) ?? numOrNull(p.targetPrice);
      if (!target) continue;
      for (const bar of bars) {
        if (bar.high >= target) {
          // 跳空高开按更优开盘价（与 engine 的 max(open, target) 一致）
          hints.push(buildHint(order.id, order.mode, 'sell', bar, Math.max(bar.open, target), stockCode));
          break;
        }
      }
      continue;
    }

    if (order.mode === 'pullback_sell') {
      // monitorPrice 在 engine 中存于 target_price；anchorPrice>0 表示已开始跟踪最高价
      const monitor = numOrNull(order.targetPrice);
      const pct = Number(p.pullbackPct) || 0;
      const priceMode = p.priceMode === 'close' ? 'close' : 'trigger';
      if (!monitor || !(pct > 0)) continue;
      let tracked = numOrNull(order.anchorPrice);
      for (const bar of bars) {
        if (tracked == null) {
          if (bar.high < monitor - 1e-9) continue;
          tracked = bar.high;
        } else {
          tracked = Math.max(tracked, bar.high);
        }
        const line = roundPrice(tracked * (1 - pct / 100), stockCode);
        const hit = priceMode === 'close' ? bar.close <= line : bar.low <= line;
        if (hit) {
          hints.push(buildHint(order.id, order.mode, 'sell', bar, line, stockCode));
          break;
        }
      }
      continue;
    }

    if (order.mode === 'dip_buy') {
      const monitor = numOrNull(order.targetPrice);
      const pct = Number(p.bouncePct) || 0;
      const priceMode = p.priceMode === 'close' ? 'close' : 'trigger';
      if (!monitor || !(pct > 0)) continue;
      let tracked = numOrNull(order.anchorPrice);
      for (const bar of bars) {
        if (tracked == null) {
          if (bar.low > monitor + 1e-9) continue;
          tracked = bar.low;
        } else {
          tracked = Math.min(tracked, bar.low);
        }
        const line = roundPrice(tracked * (1 + pct / 100), stockCode);
        const hit = priceMode === 'close' ? bar.close >= line : bar.high >= line;
        if (hit) {
          hints.push(buildHint(order.id, order.mode, 'buy', bar, line, stockCode));
          break;
        }
      }
    }
  }

  return hints.sort((a, b) => a.time.localeCompare(b.time));
}
