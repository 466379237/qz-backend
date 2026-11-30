import { and, desc, eq, gte, isNull, lt, lte } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { holdingSnapshots, intradayTRecords, stockPool } from '../../../db/schema.js';
import { dateKeyToDayEnd, dateKeyToDayStart, num, toDateKey } from '../../../utils/doTCommon.js';
import { isTradingDay } from '../../../utils/tradingDays.js';
import { classifySecurityType } from '../../../utils/securityType.js';
import { DOT_DIRECTION } from '../../../constants/doTParams.js';
import type { NodeContext, NodeExecutionResult, NodeHandler, WorkflowNodeDef } from '../types.js';

/**
 * 持仓做T对账检查（holdingReconcileCheck）
 *
 * 口径：上一交易日快照数量 + 当日正T(BUY_FIRST)首腿买入 - 当日反T(SELL_FIRST)首腿卖出 = 最新持有数量
 *
 * 为什么放在 rule 节点：
 *   对账是纯规则计算，0 次大模型；结果只读，不写业务表（落库由 holdingReconcile.service 负责），
 *   这样工作流 run/step 天然留下执行日志，且可以被编辑器试跑与回归。
 *
 * 检查项覆盖原始 5 条要求：
 *   实时性 → QUOTE_FRESHNESS；字段完整性 → HOLDING_FIELDS / CURRENT_SNAPSHOT；
 *   关联依赖 → PREV_SNAPSHOT / T_RECORDS；异常状态 → RESIDUAL / MIXED_DIRECTION / SUSPENDED。
 */

type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'SKIP';
type RiskLevel = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';

interface ReconcileCheck {
  code: string;
  label: string;
  status: CheckStatus;
  level: RiskLevel;
  detail: string;
}

const LEVEL_WEIGHT: Record<RiskLevel, number> = { NONE: 0, LOW: 1, MEDIUM: 2, HIGH: 3 };

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function highestRisk(checks: ReconcileCheck[]): RiskLevel {
  let level: RiskLevel = 'NONE';
  for (const check of checks) {
    if (LEVEL_WEIGHT[check.level] > LEVEL_WEIGHT[level]) level = check.level;
  }
  return level;
}

function daysSince(value: unknown): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return Math.floor((Date.now() - date.getTime()) / 86_400_000);
}

function skipped(reason: string, extra: Record<string, any> = {}): NodeExecutionResult {
  return {
    output: {
      result: {
        stockCode: String(extra.stockCode ?? ''),
        stockName: String(extra.stockName ?? ''),
        tradeDate: String(extra.tradeDate ?? ''),
        balanced: false,
        skipped: true,
        skipReason: reason,
        prev: null,
        current: null,
        tRecords: { buyQty: 0, sellQty: 0, count: 0, rows: [] },
        expectedQty: 0,
        residualQty: 0,
        checks: [],
        anomalies: [],
        riskLevel: 'NONE' as RiskLevel,
        suggestion: '',
      },
    },
  };
}

export const holdingReconcileCheckHandler: NodeHandler = async (
  _node: WorkflowNodeDef,
  ctx: NodeContext,
): Promise<NodeExecutionResult> => {
  const input = (ctx.input ?? {}) as Record<string, any>;
  const userId = Number(input.userId ?? ctx.userId);
  const stockCode = String(input.stockCode ?? '').trim();
  const tradeDate = String(input.tradeDate ?? '').trim();

  if (!Number.isInteger(userId) || userId <= 0) {
    return skipped('缺少有效的用户信息');
  }
  if (!/^\d{6}$/.test(stockCode)) {
    return skipped('股票代码需为 6 位数字', { stockCode, tradeDate });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || Number.isNaN(dateKeyToDayStart(tradeDate).getTime())) {
    return skipped('日期格式无效，应为 YYYY-MM-DD', { stockCode, tradeDate });
  }
  if (!isTradingDay(tradeDate)) {
    return skipped('非交易日，无需对账', { stockCode, tradeDate });
  }

  const dayStart = dateKeyToDayStart(tradeDate);
  const dayEnd = dateKeyToDayEnd(tradeDate);
  const db = getDb();

  const [holding] = await db
    .select({
      stockName: stockPool.stockName,
      securityType: stockPool.securityType,
      quantity: stockPool.quantity,
      latestPrice: stockPool.latestPrice,
      marketStatus: stockPool.marketStatus,
      updatedAt: stockPool.updatedAt,
    })
    .from(stockPool)
    .where(and(
      eq(stockPool.userId, userId),
      eq(stockPool.stockCode, stockCode),
      isNull(stockPool.deletedAt),
    ))
    .limit(1);

  if (!holding) {
    return skipped('股池中没有该股票的持仓记录', { stockCode, tradeDate });
  }

  const [currentSnap] = await db
    .select({
      quantity: holdingSnapshots.quantity,
      latestPrice: holdingSnapshots.latestPrice,
      snapshotDate: holdingSnapshots.snapshotDate,
    })
    .from(holdingSnapshots)
    .where(and(
      eq(holdingSnapshots.userId, userId),
      eq(holdingSnapshots.stockCode, stockCode),
      gte(holdingSnapshots.snapshotDate, dayStart),
      lte(holdingSnapshots.snapshotDate, dayEnd),
    ))
    .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
    .limit(1);

  const [prevSnap] = await db
    .select({
      quantity: holdingSnapshots.quantity,
      snapshotDate: holdingSnapshots.snapshotDate,
    })
    .from(holdingSnapshots)
    .where(and(
      eq(holdingSnapshots.userId, userId),
      eq(holdingSnapshots.stockCode, stockCode),
      // 上一快照：早于当日零点
      lt(holdingSnapshots.snapshotDate, dayStart),
    ))
    .orderBy(desc(holdingSnapshots.snapshotDate), desc(holdingSnapshots.id))
    .limit(1);

  const tRows = await db
    .select({
      direction: intradayTRecords.direction,
      openQty: intradayTRecords.openQty,
      openPrice: intradayTRecords.openPrice,
      openTime: intradayTRecords.openTime,
    })
    .from(intradayTRecords)
    .where(and(
      eq(intradayTRecords.userId, userId),
      eq(intradayTRecords.stockCode, stockCode),
      gte(intradayTRecords.tradeDate, dayStart),
      lte(intradayTRecords.tradeDate, dayEnd),
      isNull(intradayTRecords.deletedAt),
    ))
    .orderBy(desc(intradayTRecords.id));

  const checks: ReconcileCheck[] = [];
  const stockName = String(holding.stockName || stockCode);
  const securityType = (String(holding.securityType || '') || classifySecurityType(stockCode, stockName));

  // 1) 行情实时性：股池更新时间距今天数
  const staleDays = daysSince(holding.updatedAt);
  if (staleDays === null) {
    checks.push({ code: 'QUOTE_FRESHNESS', label: '行情实时性', status: 'WARN', level: 'MEDIUM', detail: '股票池更新时间缺失，无法判断行情新鲜度' });
  } else if (staleDays > 7) {
    checks.push({ code: 'QUOTE_FRESHNESS', label: '行情实时性', status: 'FAIL', level: 'HIGH', detail: `行情已 ${staleDays} 天未更新，请先刷新行情再对账` });
  } else if (staleDays > 3) {
    checks.push({ code: 'QUOTE_FRESHNESS', label: '行情实时性', status: 'WARN', level: 'MEDIUM', detail: `行情已 ${staleDays} 天未更新，对账结果可能滞后` });
  } else {
    checks.push({ code: 'QUOTE_FRESHNESS', label: '行情实时性', status: 'PASS', level: 'NONE', detail: '行情在有效期内' });
  }

  // 2) 持仓字段完整性：数量/证券类型
  const poolQty = holding.quantity === null || holding.quantity === undefined ? null : toNumber(holding.quantity);
  if (poolQty === null || poolQty < 0) {
    checks.push({ code: 'HOLDING_FIELDS', label: '持仓字段完整性', status: 'FAIL', level: 'HIGH', detail: '持股数量为空或为负数' });
  } else if (!String(holding.securityType ?? '').trim()) {
    checks.push({ code: 'HOLDING_FIELDS', label: '持仓字段完整性', status: 'FAIL', level: 'HIGH', detail: '证券类型为空，无法确定最小交易单位' });
  } else {
    checks.push({ code: 'HOLDING_FIELDS', label: '持仓字段完整性', status: 'PASS', level: 'NONE', detail: '持股数量与证券类型完整' });
  }

  // 3) 上一快照：对账基准
  if (!prevSnap) {
    checks.push({ code: 'PREV_SNAPSHOT', label: '上一交易日快照', status: 'SKIP', level: 'MEDIUM', detail: '缺少上一交易日快照，无法建立对账基准' });
  } else {
    checks.push({ code: 'PREV_SNAPSHOT', label: '上一交易日快照', status: 'PASS', level: 'NONE', detail: `基准 ${toDateKey(prevSnap.snapshotDate)} 持股 ${toNumber(prevSnap.quantity)} 股` });
  }

  // 4) 当日快照：缺失时用股池数量兜底
  const currentQty = currentSnap ? toNumber(currentSnap.quantity) : (poolQty ?? 0);
  if (currentSnap) {
    checks.push({ code: 'CURRENT_SNAPSHOT', label: '当日快照', status: 'PASS', level: 'NONE', detail: `当日快照持股 ${currentQty} 股` });
  } else {
    checks.push({ code: 'CURRENT_SNAPSHOT', label: '当日快照', status: 'WARN', level: 'MEDIUM', detail: `当日无快照，已用股池持股 ${currentQty} 股兜底` });
  }

  // 5) 当日做T汇总（首腿）
  const tBuyQty = tRows
    .filter((row) => String(row.direction) === DOT_DIRECTION.BUY_FIRST)
    .reduce((sum, row) => sum + toNumber(row.openQty), 0);
  const tSellQty = tRows
    .filter((row) => String(row.direction) === DOT_DIRECTION.SELL_FIRST)
    .reduce((sum, row) => sum + toNumber(row.openQty), 0);
  const tCount = tRows.length;
  if (tCount > 0) {
    checks.push({ code: 'T_RECORDS', label: '当日做T记录', status: 'PASS', level: 'NONE', detail: `已登记 ${tCount} 笔（买入 ${tBuyQty} 股 / 卖出 ${tSellQty} 股）` });
  } else {
    checks.push({ code: 'T_RECORDS', label: '当日做T记录', status: 'SKIP', level: 'NONE', detail: '当日无做T记录' });
  }

  // 6) 双向混做：同日正T + 反T 都有，提示核对
  if (tBuyQty > 0 && tSellQty > 0) {
    checks.push({ code: 'MIXED_DIRECTION', label: '双向混做', status: 'WARN', level: 'MEDIUM', detail: '当日同时存在正T与反T记录，请确认对账口径' });
  }

  // 7) 差额：核心对账项
  const prevQty = prevSnap ? toNumber(prevSnap.quantity) : 0;
  const expectedQty = prevQty + tBuyQty - tSellQty;
  const residualQty = currentQty - expectedQty;
  let suggestion = '持股数量与快照及做T记录一致';
  if (residualQty === 0) {
    checks.push({ code: 'RESIDUAL', label: '数量对账', status: 'PASS', level: 'NONE', detail: `期望 ${expectedQty} 股，实际 ${currentQty} 股，完全平衡` });
  } else if (residualQty < 0) {
    checks.push({ code: 'RESIDUAL', label: '数量对账', status: 'FAIL', level: 'HIGH', detail: `实际持股比期望少 ${Math.abs(residualQty)} 股，可能存在未登记的卖出` });
    suggestion = `较期望少 ${Math.abs(residualQty)} 股，请在聊天窗回复新增交易（反T/减仓）`;
  } else {
    checks.push({ code: 'RESIDUAL', label: '数量对账', status: 'FAIL', level: 'HIGH', detail: `实际持股比期望多 ${residualQty} 股，可能存在未登记的买入或送转` });
    suggestion = `较期望多 ${residualQty} 股，请在聊天窗回复新增交易（正T/加仓）`;
  }

  // 8) 停牌：不可做T
  if (String(holding.marketStatus ?? '').includes('停牌')) {
    checks.push({ code: 'SUSPENDED', label: '停牌状态', status: 'WARN', level: 'MEDIUM', detail: '该股票处于停牌状态，暂不能登记做T' });
  }

  const anomalies = checks
    .filter((check) => check.status === 'FAIL' || check.status === 'WARN')
    .map((check) => ({ code: check.code, label: check.label, status: check.status, detail: check.detail }));

  return {
    output: {
      result: {
        stockCode,
        stockName,
        tradeDate,
        securityType,
        balanced: residualQty === 0,
        skipped: false,
        skipReason: '',
        prev: prevSnap ? { snapshotDate: toDateKey(prevSnap.snapshotDate), quantity: prevQty } : null,
        current: { snapshotDate: currentSnap ? toDateKey(currentSnap.snapshotDate) : null, quantity: currentQty, fromSnapshot: Boolean(currentSnap) },
        tRecords: {
          buyQty: tBuyQty,
          sellQty: tSellQty,
          count: tCount,
          rows: tRows.map((row) => ({
            direction: String(row.direction),
            openQty: toNumber(row.openQty),
            openPrice: toNumber(row.openPrice),
            openTime: row.openTime instanceof Date ? toDateKey(row.openTime) : String(row.openTime ?? ''),
          })),
        },
        expectedQty,
        residualQty,
        checks,
        anomalies,
        riskLevel: highestRisk(checks),
        suggestion,
      },
    },
  };
};
