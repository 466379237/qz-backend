import { holdingReconcileService } from './holdingReconcile.service.js';

/**
 * 做T 登记前的「能不能把持股差额对上」校验
 *
 * 为什么要有它：聊天补录做T 的场景里，用户填的这一批记录应该正好解释掉对账差额。
 * 填错方向或数量时，历史行为是「照样写库 + 回复里说一句没对上」，结果是：
 *   1) 用户拿不回表单，只能重新输一遍；
 *   2) 每试一次就多一批记录，把差额越搞越乱（线上出现过连写 4 笔）。
 * 所以要在「点确定」之前就拦下来：接口返回业务错误、确认单不消费、表单原样保留。
 *
 * 放公共服务的理由：工作流的写节点（兜底）和聊天确认接口（主路径）要用同一套口径，
 * 两处各写一遍迟早会漂移。
 */

export interface DeltaGuardRow {
  stockCode?: string | null;
  direction?: string | null;
  openQty?: number | string | null;
  openTime?: unknown;
}

export interface DeltaGuardResult {
  ok: boolean;
  /** ok=false 时的中文原因（可直接展示给用户） */
  message?: string;
}

/** 首腿时间 → 交易日（兼容 Date / ISO / "YYYY-MM-DD HH:mm:ss"，统一本地口径） */
export function tradeDateOfRow(row: DeltaGuardRow): string {
  const raw = row?.openTime;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return `${raw.getFullYear()}-${pad(raw.getMonth() + 1)}-${pad(raw.getDate())}`;
  }
  const text = String(raw ?? '').trim();
  const matched = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (matched) return `${matched[1]}-${matched[2]}-${matched[3]}`;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return '';
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}

/** 差额翻人话：正数=实际比记录多，负数=实际比记录少 */
function gapText(value: number): string {
  const abs = Math.abs(value);
  if (abs === 0) return '0 股';
  return value > 0 ? `实际比记录多 ${abs} 股` : `实际比记录少 ${abs} 股`;
}

export async function checkDoTBatchMatchesDelta(
  userId: number,
  rows: DeltaGuardRow[],
): Promise<DeltaGuardResult> {
  // 按（股票 + 交易日）汇总这一批的买卖数量
  const groups = new Map<string, { stockCode: string; tradeDate: string; buy: number; sell: number }>();
  for (const row of rows ?? []) {
    const stockCode = String(row?.stockCode ?? '').trim();
    const tradeDate = tradeDateOfRow(row);
    if (!/^\d{6}$/.test(stockCode) || !tradeDate) continue;
    const key = `${stockCode}:${tradeDate}`;
    const item = groups.get(key) ?? { stockCode, tradeDate, buy: 0, sell: 0 };
    const qty = Number(row?.openQty) || 0;
    if (String(row?.direction) === 'BUY_FIRST') item.buy += qty;
    else if (String(row?.direction) === 'SELL_FIRST') item.sell += qty;
    groups.set(key, item);
  }

  for (const item of groups.values()) {
    const latest = await holdingReconcileService
      .getLatest(userId, item.stockCode, item.tradeDate)
      .catch(() => null);
    // 没有对账结果 / 对账被跳过 → 不属于「补录差额」场景，不拦
    if (!latest) continue;
    if (String(latest.status) === 'SKIPPED') continue;

    const residual = Number(latest.residualQty ?? 0);
    if (!Number.isFinite(residual) || residual === 0) continue;

    const net = item.buy - item.sell;
    // 买卖数量相同（一笔完整的做T，持仓不变）：不解释差额，但也不算错，放行
    if (net === 0) continue;

    const after = residual - net;
    if (after === 0) continue;

    const prefix = groups.size > 1 ? `${item.stockCode} ` : '';
    return {
      ok: false,
      message: `${prefix}这批登记和持股对不上：现在${gapText(residual)}，`
        + `按这批（买入 ${item.buy} 股 / 卖出 ${item.sell} 股）算完会变成${gapText(after)}。`
        + '请检查方向或数量后再提交（记录没有写入）',
    };
  }
  return { ok: true };
}
