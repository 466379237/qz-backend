import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { stockReconcileChecks } from '../db/schema.js';
import { runWorkflow } from '../modules/ai-workflow/engine.js';
import { sysConfigService } from './sysConfig.service.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';

/**
 * 持仓做T对账服务（stock_reconcile_v1 的业务外壳）
 *
 * 职责边界：
 *   - 工作流只做「只读计算 + 结构化输出」（holdingReconcileCheck），天然留下 run/step 日志；
 *   - 本服务负责开关、跑工作流、把结果按（用户+股票+复盘日）落库、标记 RESOLVED；
 *   - 页面调用异步且带超时，不阻塞页面交互。
 */

export type ReconcileRiskLevel = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH';

export interface ReconcileCheckItem {
  code: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL' | 'SKIP';
  level: ReconcileRiskLevel;
  detail: string;
}

export interface ReconcileResult {
  disabled?: boolean;
  error?: string;
  recordId?: number | null;
  runId?: number | null;
  balanced?: boolean;
  skipped?: boolean;
  skipReason?: string;
  residualQty?: number;
  expectedQty?: number;
  riskLevel?: ReconcileRiskLevel;
  suggestion?: string;
  anomalies?: Array<{ code: string; label: string; status: string; detail: string }>;
  checks?: ReconcileCheckItem[];
  stockCode?: string;
  stockName?: string;
  tradeDate?: string;
}

async function getConfigValue(key: string): Promise<string> {
  const row: any = await sysConfigService.getByKey(key);
  if (!row || row.deletedAt || row.enabled === false) return '';
  return String(row.configValue ?? '').trim();
}

class HoldingReconcileService {
  /** 对账开关：stock_reconcile_enabled */
  async isEnabled(): Promise<boolean> {
    const value = (await getConfigValue('stock_reconcile_enabled')).toLowerCase();
    return value === 'true' || value === '1';
  }

  /**
   * 执行一次对账（跑工作流 + 落库）
   * 任何异常都返回结构化 error，由调用方决定是否回退旧逻辑，绝不向页面抛错。
   */
  async runCheck(params: { userId: number; stockCode: string; tradeDate: string }): Promise<ReconcileResult> {
    const { userId, stockCode, tradeDate } = params;
    if (!(await this.isEnabled())) {
      return { disabled: true, balanced: false, skipped: true, skipReason: '对账开关已关闭' };
    }
    const workflowKey = (await getConfigValue('stock_reconcile_workflow_key')) || 'stock_reconcile_v1';

    let outcome: any;
    try {
      outcome = await runWorkflow({
        workflowKey,
        userId,
        triggerType: 'API',
        bizKey: `${userId}:${stockCode}:${tradeDate}`,
        input: { userId, stockCode, tradeDate },
      });
    } catch (error: any) {
      logger.warn(`[reconcile] 工作流执行失败 user=${userId} stock=${stockCode} date=${tradeDate}: ${error?.message || error}`);
      return { error: error?.message || '对账工作流执行失败' };
    }

    if (outcome.status !== 'SUCCESS' && outcome.status !== 'PARTIAL') {
      logger.warn(`[reconcile] 工作流未成功 stock=${stockCode} status=${outcome.status} ${outcome.errorMessage || ''}`);
      return { error: outcome.errorMessage || `对账工作流状态 ${outcome.status}`, runId: Number(outcome.runId) || null };
    }

    const result = (outcome.output?.result ?? outcome.output ?? {}) as Record<string, any>;
    const recordId = await this.saveResult(userId, stockCode, tradeDate, result, Number(outcome.runId) || null);

    logger.info(
      `[reconcile] user=${userId} stock=${stockCode} date=${tradeDate} balanced=${result.balanced} `
      + `skipped=${result.skipped} residual=${result.residualQty} risk=${result.riskLevel} run=${outcome.runId}`,
    );

    return {
      recordId,
      runId: Number(outcome.runId) || null,
      balanced: Boolean(result.balanced),
      skipped: Boolean(result.skipped),
      skipReason: String(result.skipReason ?? ''),
      residualQty: Number(result.residualQty ?? 0),
      expectedQty: Number(result.expectedQty ?? 0),
      riskLevel: (result.riskLevel ?? 'NONE') as ReconcileRiskLevel,
      suggestion: String(result.suggestion ?? ''),
      anomalies: Array.isArray(result.anomalies) ? result.anomalies : [],
      checks: Array.isArray(result.checks) ? result.checks : [],
      stockCode: String(result.stockCode ?? stockCode),
      stockName: String(result.stockName ?? ''),
      tradeDate: String(result.tradeDate ?? tradeDate),
    };
  }

  /** 按（用户+股票+复盘日）落库；已 RESOLVED 的记录不再被覆盖 */
  private async saveResult(
    userId: number,
    stockCode: string,
    tradeDate: string,
    result: Record<string, any>,
    runId: number | null,
  ): Promise<number | null> {
    const db = getDb();
    const status = result.skipped
      ? 'SKIPPED'
      : (result.balanced ? 'BALANCED' : 'UNBALANCED');

    const values = {
      stockName: String(result.stockName ?? ''),
      prevSnapshotDate: result.prev?.snapshotDate ?? null,
      prevQty: Number(result.prev?.quantity ?? 0),
      currentQty: Number(result.current?.quantity ?? 0),
      tBuyQty: Number(result.tRecords?.buyQty ?? 0),
      tSellQty: Number(result.tRecords?.sellQty ?? 0),
      tCount: Number(result.tRecords?.count ?? 0),
      expectedQty: Number(result.expectedQty ?? 0),
      residualQty: Number(result.residualQty ?? 0),
      balanced: Boolean(result.balanced),
      status,
      riskLevel: String(result.riskLevel ?? 'NONE'),
      resultJson: result,
      suggestion: String(result.suggestion ?? '').slice(0, 255) || null,
      runId,
      checkedAt: new Date(),
    };

    const [existing] = await db
      .select({ id: stockReconcileChecks.id, status: stockReconcileChecks.status })
      .from(stockReconcileChecks)
      .where(and(
        eq(stockReconcileChecks.userId, userId),
        eq(stockReconcileChecks.stockCode, stockCode),
        eq(stockReconcileChecks.tradeDate, tradeDate),
      ))
      .limit(1);

    if (!existing) {
      const [inserted] = await db.insert(stockReconcileChecks).values({
        uuid: generateUuid(),
        userId,
        stockCode,
        tradeDate,
        ...values,
        resultJson: values.resultJson as any,
      } as any).$returningId();
      return inserted?.id ?? null;
    }

    if (existing.status === 'RESOLVED') return Number(existing.id);

    await db.update(stockReconcileChecks).set({
      ...values,
      resultJson: values.resultJson as any,
    } as any).where(eq(stockReconcileChecks.id, existing.id));
    return Number(existing.id);
  }

  /** 最近的检查结果（页面标签/排查） */
  async getLatest(userId: number, stockCode: string, tradeDate: string) {
    const db = getDb();
    const [row] = await db
      .select()
      .from(stockReconcileChecks)
      .where(and(
        eq(stockReconcileChecks.userId, userId),
        eq(stockReconcileChecks.stockCode, stockCode),
        eq(stockReconcileChecks.tradeDate, tradeDate),
      ))
      .orderBy(desc(stockReconcileChecks.id))
      .limit(1);
    return row ?? null;
  }

  /**
   * 做T 落库成功后标记已处理
   * 为什么吞异常：标记失败只影响对账行状态，不能反过来让已经成功的登记失败。
   */
  async markResolved(userId: number, stockCode: string, tradeDate: string): Promise<void> {
    try {
      const db = getDb();
      await db.update(stockReconcileChecks).set({
        status: 'RESOLVED',
        balanced: true,
        residualQty: 0,
        resolvedAt: new Date(),
        resolvedBy: userId,
      } as any).where(and(
        eq(stockReconcileChecks.userId, userId),
        eq(stockReconcileChecks.stockCode, stockCode),
        eq(stockReconcileChecks.tradeDate, tradeDate),
      ));
      logger.info(`[reconcile] 标记已处理 user=${userId} stock=${stockCode} date=${tradeDate}`);
    } catch (error: any) {
      logger.warn(`[reconcile] 标记已处理失败 user=${userId} stock=${stockCode}: ${error?.message || error}`);
    }
  }
}

export const holdingReconcileService = new HoldingReconcileService();
