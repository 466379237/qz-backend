import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type NodeExecutionResult,
  type NodeHandler,
  type WorkflowNodeDef,
} from '../types.js';
import { DOT_DIRECTION } from '../../../constants/doTParams.js';

/**
 * 持股变动方向判断（holdingChangeDirection）
 *
 * 场景：个人复盘页检测到「今日持股较上一交易日有净变动」后，由工作流判断方向：
 *   - deltaQty > 0 → 正T（BUY_FIRST，先买后卖）
 *   - deltaQty < 0 → 反T（SELL_FIRST，先卖后买）
 * 并把首腿草稿整理成 chat_dot_confirm_v1 可用的 { params, records, text }。
 *
 * 边界：纯计算、不取数、不写库；入参由 chatOrchestrator 检测服务组装。
 */

const DEFAULT_TARGET_RATE = 0.005;
/** 正T 首腿成本预填倍数：保证满足 10% 现金预留（成本 / 0.9 ≈ 1.111 倍） */
const BUY_CASH_COVER_RATIO = 1.2;
/** 最小交易单位：股票/ETF 100 股，可转债 10 张 */
const LOT_SIZE: Record<string, number> = { STOCK: 100, ETF: 100, CB: 10 };

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export const holdingChangeDirectionHandler: NodeHandler = async (
  _node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const stockCode = String(input.stockCode ?? '').trim();
  const stockName = String(input.stockName ?? '').trim();
  const tradeDate = String(input.tradeDate ?? '').trim();
  const securityType = String(input.securityType ?? '').trim() || 'STOCK';
  const deltaQty = toNumber(input.deltaQty);
  const avgPrice = toNumber(input.avgPrice);

  if (!/^\d{6}$/.test(stockCode) || !/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || deltaQty === 0) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '持股变动方向判断缺少必要入参（stockCode / tradeDate / deltaQty）');
  }
  if (!(avgPrice > 0)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '持股变动提示缺少有效的估算价格');
  }

  const direction = deltaQty > 0 ? DOT_DIRECTION.BUY_FIRST : DOT_DIRECTION.SELL_FIRST;
  const lot = LOT_SIZE[securityType] ?? 100;
  const rawQty = Math.abs(toNumber(input.suggestedQty) || deltaQty);
  const openQty = Math.floor(rawQty / lot) * lot;
  if (openQty <= 0) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '变动数量不足最小交易单位，无法生成做T 首腿');
  }

  // 正T 需要可用资金做开仓校验；未传入时按首腿成本 1.2 倍预填，用户可在确认卡上修改
  const availableCash = direction === DOT_DIRECTION.BUY_FIRST
    ? roundMoney(toNumber(input.availableCash) > 0
      ? toNumber(input.availableCash)
      : avgPrice * openQty * BUY_CASH_COVER_RATIO)
    : null;

  const draft = {
    direction,
    stockCode,
    stockName,
    openPrice: avgPrice,
    openQty,
    // 首腿只登记日期（后端会统一成当天 00:00:00）；与确认卡 date 控件的 value-format 对齐
    openTime: tradeDate,
    targetMode: 'RATE',
    targetRate: DEFAULT_TARGET_RATE,
    availableCash,
    // 这笔买卖已经发生（持股快照已体现），登记时不再做事前仓位/现金风控
    alreadyExecuted: true,
  };

  return {
    output: {
      prepared: {
        direction,
        deltaQty,
        draft,
        records: [draft],
        text: String(input.text ?? '').trim(),
      },
    },
  };
};
