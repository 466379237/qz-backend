import { and, desc, eq, gte, isNull, lte } from 'drizzle-orm';
import { getDb } from '../../../config/database.js';
import { holdingSnapshots, intradayTRecords, stockPool } from '../../../db/schema.js';
import { dateKeyToDayEnd, dateKeyToDayStart, num, toDateKey } from '../../../utils/doTCommon.js';
import { isTradingDay } from '../../../utils/tradingDays.js';
import { classifySecurityType } from '../../../utils/securityType.js';
import { DOT_DIRECTION } from '../../../constants/doTParams.js';
import { BASELINE_STATUS } from '../../../constants/buyPlanParams.js';
import { buyPlanBaselineService } from '../../../services/buyPlanBaseline.service.js';
import type { NodeContext, NodeExecutionResult, NodeHandler, WorkflowNodeDef } from '../types.js';

/**
 * 持仓做T对账检查（holdingReconcileCheck）
 *
 * 口径（2026-11-30 改）：股票基数余额 + 未完成做T净额 = 应有持有数量
 *
 *   为什么不再用「上一交易日快照」：快照是每日一个点，缺一天（休市/漏传/跳空）就对不上，
 *   而且昨天的持股里已经含了未平的做T，隔天再拿它当基准会把做T重复计入。
 *   基数是「用户 × 标的」的稳定锚（首次成交/手动设定），做T统一按未完成部分动态折算，
 *   与 buyPlanDetect / 持股数量三分口径共用同一个算法（buyPlanBaselineService.getExpectedBalance）。
 *
 *   未完成做T净额：正T(BUY_FIRST) 未回卖的 (openQty - closeQty) 记 +，反T(SELL_FIRST) 未回买的记 -，
 *   已 FILLED 的净影响为 0；已转基数的记录不再参与，避免与基数重复计算。
 *
 * 为什么放在 rule 节点：
 *   对账是纯规则计算，0 次大模型；结果只读，不写业务表（落库由 holdingReconcile.service 负责），
 *   这样工作流 run/step 天然留下执行日志，且可以被编辑器试跑与回归。
 *
 * 检查项：实时性 → QUOTE_FRESHNESS；字段完整性 → HOLDING_FIELDS / CURRENT_SNAPSHOT；
 *   基准 → BASELINE / T_RECORDS；异常状态 → RESIDUAL / MIXED_DIRECTION / SUSPENDED。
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

export interface ReconcileNumbers {
  /** 差额 = 实际 − 基数（相对基数的总变动） */
  deltaQty: number;
  /** 基数 + 未回做T（仅供展示） */
  expectedQty: number;
  /** 未说明 = 差额 − 未回做T；< 0 表示欠仓，> 0 表示多仓 */
  residualQty: number;
  /** 欠仓量（= max(0, −residualQty)） */
  shortfallQty: number;
  /** 只拦欠仓：residualQty >= 0 视为通过（0=对平，>0=多仓放行） */
  balanced: boolean;
}

/**
 * 持股对账的核心数值（唯一口径）
 *
 * 抽成纯函数是为了让测试直接验证生产同款公式，避免测试脚本复制一份公式后与实现漂移。
 */
export function computeReconcileNumbers(params: {
  baselineQty: number;
  currentQty: number;
  openAdjust: number;
}): ReconcileNumbers {
  const deltaQty = params.currentQty - params.baselineQty;
  const expectedQty = params.baselineQty + params.openAdjust;
  const residualQty = deltaQty - params.openAdjust;
  const shortfallQty = Math.max(0, -residualQty);
  return { deltaQty, expectedQty, residualQty, shortfallQty, balanced: residualQty >= 0 };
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

  // 基准 = 股票基数（不是上一交易日快照）
  const baseline = await buyPlanBaselineService.getBaseline(userId, stockCode).catch(() => null);
  if (!baseline || String(baseline.status) !== BASELINE_STATUS.SET) {
    return skipped('该股票还没有设置基数（基数建立后才会做持股对账）', { stockCode, tradeDate });
  }
  const baseQty = toNumber(baseline.baselineShareBalance);
  // 未完成做T净额（正T未回卖记 +，反T未回买记 -；已转基数的记录不算）
  const openAdjust = await buyPlanBaselineService
    .computeOpenTAdjust(userId, stockCode, tradeDate)
    .catch(() => 0);

  // 有效期收窄：超期做T不再计入未完成净额，必须单独告知，
  // 否则用户只会看到差额突然变化、却不知道是哪几笔到期导致的
  const expiryStat = await buyPlanBaselineService
    .countExpiredOpenT(userId, stockCode, tradeDate)
    .catch(() => ({ openCount: 0, expiredCount: 0, expiredIds: [] as number[] }));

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

  // 3) 股票基数：对账基准
  checks.push({
    code: 'BASELINE',
    label: '股票基数',
    status: 'PASS',
    level: 'NONE',
    detail: `基数余额 ${baseQty} 股（${String(baseline.baselineTradeDate).slice(0, 10)} 建立，来源 ${String(baseline.baselineSource)}）`,
  });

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
  const adjustText = `${openAdjust >= 0 ? '+' : ''}${openAdjust}`;
  if (tCount > 0) {
    checks.push({
      code: 'T_RECORDS',
      label: '做T记录',
      status: 'PASS',
      level: 'NONE',
      detail: `当日登记 ${tCount} 笔（买入 ${tBuyQty} 股 / 卖出 ${tSellQty} 股）；未完成做T合计 ${adjustText} 股`,
    });
  } else {
    checks.push({
      code: 'T_RECORDS',
      label: '做T记录',
      status: 'SKIP',
      level: 'NONE',
      detail: `当日无做T记录；未完成做T合计 ${adjustText} 股`,
    });
  }

  // 5.1) 做T有效期：超期记录已不再冲减差额，必须显式告知
  if (expiryStat.openCount === 0) {
    checks.push({
      code: 'DOT_EXPIRY',
      label: '做T有效期',
      status: 'SKIP',
      level: 'NONE',
      detail: '没有未完成的做T记录',
    });
  } else if (expiryStat.expiredCount > 0) {
    checks.push({
      code: 'DOT_EXPIRY',
      label: '做T有效期',
      status: 'WARN',
      level: 'MEDIUM',
      detail: `${expiryStat.openCount} 笔未完成做T中已有 ${expiryStat.expiredCount} 笔超期`
        + `（id: ${expiryStat.expiredIds.join(', ')}），已不计入差额；请回买、转基数或标记放弃`,
    });
  } else {
    checks.push({
      code: 'DOT_EXPIRY',
      label: '做T有效期',
      status: 'PASS',
      level: 'NONE',
      detail: `${expiryStat.openCount} 笔未完成做T均在有效期内`,
    });
  }

  // 6) 双向混做：同日正T + 反T 都有，提示核对
  if (tBuyQty > 0 && tSellQty > 0) {
    checks.push({ code: 'MIXED_DIRECTION', label: '双向混做', status: 'WARN', level: 'MEDIUM', detail: '当日同时存在正T与反T记录，请确认对账口径' });
  }

  // 7) 差额：核心对账项
  //   差额     = 实际持股 − 基数            （相对基数的总变动）
  //   未说明   = 差额 − 未回做T净额          （扣掉已登记的做T后还剩多少没来路）
  //   判定口径 = 只拦「欠仓」（未说明 < 0），多仓按加仓处理放行：
  //              实际比「基数+做T」少 → 可能卖飞未回补/卖出漏记，风险敞口必须解释
  //              实际比「基数+做T」多 → 加仓是主动行为，不强制说明
  const {
    deltaQty, expectedQty, residualQty, shortfallQty, balanced,
  } = computeReconcileNumbers({ baselineQty: baseQty, currentQty, openAdjust });
  const sign = (value: number) => `${value > 0 ? '+' : ''}${value}`;
  const formula = `基数 ${baseQty} 股 → 实际 ${currentQty} 股，差额 ${sign(deltaQty)} 股；`
    + `未回做T ${sign(openAdjust)} 股`;
  let suggestion = '持股变动已被基数和做T解释清楚';
  if (residualQty === 0) {
    checks.push({
      code: 'RESIDUAL',
      label: '数量对账',
      status: 'PASS',
      level: 'NONE',
      detail: `${formula}，没有未说明的数量`,
    });
  } else if (residualQty < 0) {
    checks.push({
      code: 'RESIDUAL',
      label: '数量对账',
      status: 'FAIL',
      level: 'HIGH',
      detail: `${formula}，还有 ${Math.abs(residualQty)} 股没说明（实际比「基数+做T」少），可能存在未登记的卖出/减仓`,
    });
    suggestion = `还有 ${Math.abs(residualQty)} 股没说明，请在聊天窗回复新增交易（反T/减仓）`;
  } else {
    // 多仓放行：不置 UNBALANCED、不主动发问，仅在对账详情里如实记录
    checks.push({
      code: 'RESIDUAL',
      label: '数量对账',
      status: 'PASS',
      level: 'NONE',
      detail: `${formula}，多出 ${residualQty} 股（实际比「基数+做T」多），按加仓处理，无需说明`,
    });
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
        balanced,
        skipped: false,
        skipReason: '',
        /** 基准=股票基数（prev 为兼容老字段，含义同基数余额） */
        baseline: {
          baselineQty: toNumber(baseline.baselineQty),
          shareBalance: baseQty,
          tradeDate: String(baseline.baselineTradeDate).slice(0, 10),
          source: String(baseline.baselineSource),
        },
        prev: { snapshotDate: String(baseline.baselineTradeDate).slice(0, 10), quantity: baseQty },
        current: {
          snapshotDate: currentSnap ? toDateKey(currentSnap.snapshotDate) : null,
          quantity: currentQty,
          fromSnapshot: Boolean(currentSnap),
          /** 现价（给询问文案里的示例价兜底，没有操作记录均价时用它） */
          latestPrice: toNumber(currentSnap?.latestPrice ?? holding.latestPrice),
        },
        tRecords: {
          buyQty: tBuyQty,
          sellQty: tSellQty,
          count: tCount,
          /** 未完成做T对持仓的净影响（正=多、负=少），对账口径就是它 */
          openAdjust,
          rows: tRows.map((row) => ({
            direction: String(row.direction),
            openQty: toNumber(row.openQty),
            openPrice: toNumber(row.openPrice),
            openTime: row.openTime instanceof Date ? toDateKey(row.openTime) : String(row.openTime ?? ''),
          })),
        },
        /** 差额 = 实际 − 基数（总变动） */
        deltaQty,
        /** 基数 + 未回做T（仅供展示，判定看 residualQty） */
        expectedQty,
        /** 未说明 = 差额 − 未回做T；< 0 表示欠仓（唯一需要说明的方向） */
        residualQty,
        /** 欠仓量（= max(0, −residualQty)），> 0 才需要用户解释 */
        shortfallQty,
        /** 做T有效期统计：openCount 未完成笔数 / expiredCount 其中已超期笔数 */
        dotExpiry: {
          openCount: expiryStat.openCount,
          expiredCount: expiryStat.expiredCount,
          expiredIds: expiryStat.expiredIds,
        },
        checks,
        anomalies,
        riskLevel: highestRisk(checks),
        suggestion,
      },
    },
  };
};
