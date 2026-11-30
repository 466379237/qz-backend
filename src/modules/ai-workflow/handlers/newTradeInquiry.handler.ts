import { classifySecurityType } from '../../../utils/securityType.js';
import { DOT_DIRECTION } from '../../../constants/doTParams.js';
import type { NodeContext, NodeExecutionResult, NodeHandler, WorkflowNodeDef } from '../types.js';

/**
 * 新增交易询问文案（newTradeInquiryPrompt）
 *
 * 场景：对账失衡（持股数量与「上一快照 + 已登记做T」对不上）时，
 * 生成一条总结消息：说明净变动与已登记数量，并给出「做几笔」的回复示例。
 *
 * 为什么纯规则：
 *   文案结构固定、零大模型调用，保证 8s 内完成且结果可预期；
 *   真正的多笔解析交给后续聊天意图智能体（chat_master_v1 v4 / chat-dot-intent）。
 */

const LOT_SIZE: Record<string, number> = { STOCK: 100, ETF: 100, CB: 10 };
const BUY_CASH_COVER_RATIO = 1.2;

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export const newTradeInquiryPromptHandler: NodeHandler = async (
  _node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const stockCode = String(input.stockCode ?? '').trim();
  const stockName = String(input.stockName ?? '').trim() || stockCode;
  const tradeDate = String(input.tradeDate ?? '').trim();
  const residualQty = toNumber(input.residualQty);

  if (!/^\d{6}$/.test(stockCode) || !tradeDate) {
    return { output: { content: '', direction: null, suggestedQty: 0, availableCash: null } };
  }

  const prevQty = toNumber(input.prevQty);
  const currentQty = toNumber(input.currentQty);
  const tBuyQty = toNumber(input.tBuyQty);
  const tSellQty = toNumber(input.tSellQty);
  const securityType = String(input.securityType ?? '').trim() || classifySecurityType(stockCode, stockName);
  const avgPrice = toNumber(input.avgPrice);
  const priceDigits = securityType === 'STOCK' ? 2 : 3;

  const direction = residualQty < 0
    ? DOT_DIRECTION.SELL_FIRST
    : (residualQty > 0 ? DOT_DIRECTION.BUY_FIRST : null);

  // 建议数量：差额与可卖底仓取小，再按最小交易单位向下取整
  const lot = LOT_SIZE[securityType] ?? 100;
  const sellableQty = input.sellableQty === undefined ? Math.abs(residualQty) : Math.max(0, toNumber(input.sellableQty));
  const rawQty = Math.min(Math.abs(residualQty), sellableQty || Math.abs(residualQty));
  const suggestedQty = Math.floor(rawQty / lot) * lot;

  const availableCash = direction === DOT_DIRECTION.BUY_FIRST && avgPrice > 0 && suggestedQty > 0
    ? roundMoney(avgPrice * suggestedQty * BUY_CASH_COVER_RATIO)
    : null;

  const absResidual = Math.abs(residualQty);
  const examplePrice = avgPrice > 0 ? avgPrice.toFixed(priceDigits) : '0.000';
  const exampleQty = suggestedQty > 0 ? suggestedQty : absResidual;
  const halfQty = Math.max(lot, Math.floor(exampleQty / 2 / lot) * lot);
  const restQty = Math.max(lot, exampleQty - halfQty);

  const lines = [
    `检测到 ${stockName}（${stockCode}）${tradeDate} 持股 ${prevQty} → ${currentQty} 股；`,
    `已登记做T 买入 ${tBuyQty} 股 / 卖出 ${tSellQty} 股，仍差 ${absResidual} 股未说明。`,
    '请回复这次新增交易怎么做、做几笔，例如：',
    `· 做1笔：做T ${examplePrice}*${exampleQty}`,
    `· 做2笔：做T 2笔 ${examplePrice}*${halfQty}、${examplePrice}*${restQty}`,
    '不是做T（加仓/减仓）：回复「不用登记」。',
  ];

  return {
    output: {
      content: lines.join('\n'),
      direction,
      suggestedQty,
      availableCash,
    },
  };
};
