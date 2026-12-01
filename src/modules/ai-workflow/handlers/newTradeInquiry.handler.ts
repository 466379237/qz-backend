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

/** 序号圆圈：①~⑩，超过 10 笔退化成「11.」 */
function circled(n: number): string {
  const marks = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  return marks[n - 1] ?? `${n}.`;
}

function formatPrice(value: unknown, digits: number): string {
  const n = toNumber(value);
  return n > 0 ? n.toFixed(digits) : '—';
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

  const currentQty = toNumber(input.currentQty);
  // 对账基准是「股票基数」，不是上一交易日持股
  const baselineQty = input.baselineQty === undefined ? toNumber(input.prevQty) : toNumber(input.baselineQty);
  const openAdjust = toNumber(input.openAdjust);
  // 差额 = 实际 − 基数（总变动）；未说明 = 差额 − 未回做T
  const deltaQty = input.deltaQty === undefined
    ? currentQty - baselineQty
    : toNumber(input.deltaQty);
  const securityType = String(input.securityType ?? '').trim() || classifySecurityType(stockCode, stockName);
  const avgPrice = toNumber(input.avgPrice);
  const priceDigits = securityType === 'STOCK' ? 2 : 3;

  const openRecords: Array<{
    id: number; direction: string; openPrice: number; openQty: number; remainingQty: number;
  }> = Array.isArray(input.openRecords) ? input.openRecords : [];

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

  const sign = (value: number) => `${value > 0 ? '+' : ''}${value}`;
  const lines = [
    `检测到 ${stockName}（${stockCode}）${tradeDate} 持股和基数对不上：`,
    `基数 ${baselineQty} 股 → 实际 ${currentQty} 股，差额 ${sign(deltaQty)} 股；`
    + `未回做T ${sign(openAdjust)} 股，还有 ${absResidual} 股没说明。`,
  ];

  // 把未完成的条件单逐笔列出来：差额对不上时，最常见的原因就是其中某笔已经结束了
  if (openRecords.length) {
    lines.push(`现在挂着 ${openRecords.length} 笔未完成的条件单：`);
    openRecords.forEach((row, index) => {
      const dirText = row.direction === 'BUY_FIRST' ? '正T' : '反T';
      const remaining = Number.isFinite(row.remainingQty) ? row.remainingQty : row.openQty;
      lines.push(
        `${circled(index + 1)} ${dirText} ${formatPrice(row.openPrice, priceDigits)} × ${row.openQty} 股`
        + `（剩余 ${remaining} 股）`,
      );
    });
    lines.push(
      `如果其中哪笔其实已经结束了，回复「第${openRecords.length > 1 ? 2 : 1}笔结束」；`,
      '如果是新做的交易、或者是加仓不是做T，按下面示例回复。',
    );
  }

  lines.push(
    `请回复这 ${absResidual} 股怎么做、做几笔，例如：`,
    `· 做1笔：做T ${examplePrice}*${exampleQty}`,
    `· 做2笔：做T 2笔 ${examplePrice}*${halfQty}、${examplePrice}*${restQty}`,
    '不是做T（加仓/减仓）：回复「不用登记」。',
  );

  return {
    output: {
      content: lines.join('\n'),
      direction,
      suggestedQty,
      availableCash,
    },
  };
};
