import { aiWorkflowApprovalService } from '../../../services/aiWorkflowApproval.service.js';
import { doTRecordService } from '../../../services/doTRecord.service.js';
import { loadDoTConfig } from '../../../services/doTConfig.service.js';
import { holdingReconcileService } from '../../../services/holdingReconcile.service.js';
import { logger } from '../../../utils/logger.js';
import { latestTradingDay } from '../../../utils/tradingDays.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type WorkflowNodeDef,
} from '../types.js';
import type {
  WriteExecutionResult,
  WriteNodeHandler,
  WriteProposal,
  WriteRowOutcome,
} from '../writeContract.js';
import { DOT_CHAT_WRITE_SPEC } from '../writeCatalog.js';

/**
 * 做T 落库写节点（write.dot.createRecords）
 *
 * 数据来源优先级：
 *   1) 用户在确认卡片上改过的最终草稿（approval.decision_payload_json）；
 *   2) 暂停前的预览输出（vars.dotPreview）。
 * 落库复用 doTRecordService 同一套校验/算价/幂等，写节点只负责「取哪份数据」。
 */

function readPath(root: any, path: string): any {
  const segments = path.split('.').map((item) => item.trim()).filter(Boolean);
  let cursor = root;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function parseJson(raw: any): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

/**
 * 登记成功后把对应对账行标记为 RESOLVED
 * 为什么吞异常：对账状态只用于页面提示，不能反过来让已经成功的登记失败。
 */
async function markReconcileResolved(userId: number, rows: any[]): Promise<void> {
  const seen = new Set<string>();
  for (const row of rows) {
    const stockCode = String(row?.stockCode ?? '').trim();
    const day = String(row?.openTime ?? '').slice(0, 10);
    if (!/^\d{6}$/.test(stockCode) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const key = `${stockCode}:${day}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await holdingReconcileService.markResolved(userId, stockCode, day);
  }
}

/** 正T 可用资金预填倍数：成本 × 1.2 可满足默认 10% 现金预留 */
const BUY_CASH_COVER_RATIO = 1.2;

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 首腿日期缺省值：优先持股变动上下文里的交易日，否则取最近交易日（当天是交易日就用当天）。
 *
 * 为什么必须在这里兜底：聊天意图模型只在用户「明确说了日期」时才输出 openTime，
 * 而确认卡上的日期是选填项，用户不填时回填载荷里没有这个字段；
 * 若此处不补默认值，写节点会把 undefined 交给 validateDoTDraft，
 * 报「登记日期格式无效」并让整条子流程失败（历史上的 chat_dot_confirm_v1 FAILED 即此因）。
 *
 * 为什么不是简单的「今天」：复盘页在周末/盘后登记的是最近交易日的成交，
 * 直接用自然日会撞上「不是交易日，无法登记做 T」。
 */
function resolveDefaultOpenTime(ctx: NodeContext): string {
  const holdingDate = String((ctx.input as any)?.holdingChangeContext?.tradeDate ?? '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(holdingDate)) return `${holdingDate} 00:00:00`;
  return `${latestTradingDay()} 00:00:00`;
}

/**
 * 确认卡已不再收集「可用资金」「目标收益率」：落库前补默认值，DB 列继续有值。
 * 已经带值的（如持股变动上下文预填 / 旧确认单快照）优先，不覆盖。
 */
function fillHiddenDefaults(row: any, targetRateDefault: number, defaultOpenTime: string): any {
  if (!row || typeof row !== 'object') return row;
  const openPrice = Number(row.openPrice) || 0;
  const openQty = Number(row.openQty) || 0;
  const cash = Number(row.availableCash);
  const hasOpenTime = row.openTime !== undefined && row.openTime !== null && String(row.openTime).trim() !== '';
  return {
    ...row,
    openTime: hasOpenTime ? row.openTime : defaultOpenTime,
    targetMode: row.targetMode ?? 'RATE',
    targetRate: Number(row.targetRate) > 0 ? Number(row.targetRate) : targetRateDefault,
    availableCash: cash > 0
      ? cash
      : (row.direction === 'BUY_FIRST' && openPrice > 0 && openQty > 0
        ? roundMoney(openPrice * openQty * BUY_CASH_COVER_RATIO)
        : null),
  };
}

/** 统一补齐隐藏字段默认值（直接确认单与工作流审批两条路径共用） */
async function withHiddenDefaults(
  payload: { draft: any; records: any[]; source: string },
  defaultOpenTime: string,
) {
  const cfg = await loadDoTConfig();
  const fill = (row: any) => fillHiddenDefaults(row, cfg.threshold.targetRateDefault, defaultOpenTime);
  return {
    draft: payload.draft ? fill(payload.draft) : null,
    records: payload.records.map(fill),
    source: payload.source,
  };
}

async function resolvePayload(ctx: NodeContext): Promise<{ draft: any; records: any[]; source: string }> {
  const defaultOpenTime = resolveDefaultOpenTime(ctx);
  // 聊天确认单直接执行路径：优先读注入的最终回填载荷，绕过 approval/工作流 run
  if (ctx.confirmPayload) {
    const p = ctx.confirmPayload as any;
    const records = Array.isArray(p.records) ? p.records : [];
    const draft = p.draft ?? (records.length === 1 ? records[0] : null);
    const text = String(p.text ?? p.question ?? '').slice(0, 60);
    return withHiddenDefaults({ draft, records, source: `聊天登记：${text}` }, defaultOpenTime);
  }

  const approval = await aiWorkflowApprovalService.findLatestByRun(ctx.runId);
  const override = approval?.decisionPayloadJson ? parseJson(approval.decisionPayloadJson) : null;
  const preview = (ctx.vars?.dotPreview ?? ctx.prevOutput ?? ctx.input) as any;

  const fallbackRecords = Array.isArray(preview?.records) ? preview.records : [];
  // 确认卡只回填表单字段：技术字段（日期/目标口径/已成交标记）从上游草稿补回，
  // 避免用户在卡片上没动这些字段时丢失（如持股变动提示的 alreadyExecuted）。
  const mergeTechnicalFields = (row: any, index: number): any => {
    const fallback = fallbackRecords[index] ?? fallbackRecords[0] ?? {};
    return {
      ...row,
      openTime: row?.openTime ?? fallback?.openTime,
      targetMode: row?.targetMode ?? fallback?.targetMode,
      alreadyExecuted: row?.alreadyExecuted ?? fallback?.alreadyExecuted ?? false,
    };
  };
  const records = Array.isArray(override?.records)
    ? override.records.map(mergeTechnicalFields)
    : fallbackRecords.map(mergeTechnicalFields);
  const draft = override?.draft ?? preview?.draft ?? (records.length === 1 ? records[0] : null);
  const text = String(ctx.input?.text ?? ctx.input?.question ?? '').slice(0, 60);
  return withHiddenDefaults({ draft, records, source: `聊天登记：${text}` }, defaultOpenTime);
}

export const dotRecordWriteHandler: WriteNodeHandler = {
  writeKey: DOT_CHAT_WRITE_SPEC.writeKey,
  targetTable: DOT_CHAT_WRITE_SPEC.targetTable,
  operation: DOT_CHAT_WRITE_SPEC.operation,
  allowedFields: DOT_CHAT_WRITE_SPEC.allowedFields,
  keyFields: DOT_CHAT_WRITE_SPEC.keyFields,
  maxRowsPerRun: DOT_CHAT_WRITE_SPEC.maxRowsPerRun,
  configKeys: DOT_CHAT_WRITE_SPEC.configKeys,
  paramSchema: { type: 'object', additionalProperties: false, properties: {} },

  async propose(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteProposal> {
    const { draft, records } = await resolvePayload(ctx);
    const rows = records.length ? records : (draft ? [draft] : []);
    return {
      writeKey: this.writeKey,
      handlerKey: String(node.handlerKey ?? this.writeKey),
      targetTable: this.targetTable,
      operation: 'INSERT',
      keyFields: this.keyFields,
      proposedRows: rows.map((row: any) => ({
        direction: row.direction,
        stockCode: row.stockCode,
        stockName: row.stockName,
        openPrice: row.openPrice,
        openQty: row.openQty,
        openTime: row.openTime,
        targetMode: row.targetMode,
        targetRate: row.targetRate,
        source: 'CHAT',
        triggerMode: row.triggerMode ?? null,
        triggerParams: row.triggerParams ?? null,
        triggerMonitorPrice: row.triggerMonitorPrice ?? null,
        triggerPct: row.triggerPct ?? null,
        triggerTargetPrice: row.triggerTargetPrice ?? null,
        trainingOrderId: row.trainingOrderId ?? null,
      })),
      affectedRows: rows.length,
      wouldCreate: rows.length,
      wouldUpdate: 0,
      summary: `将登记 ${rows.length} 笔做T 记录`,
    };
  },

  async execute(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteExecutionResult> {
    const { draft, records, source } = await resolvePayload(ctx);
    if (!records.length && !draft) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '做T 写节点没有拿到草稿数据，无法登记');
    }

    const isBatch = records.length > 1;
    let created = 0;
    let total = 0;
    let duplicated = false;
    let detail: any = null;

    if (isBatch) {
      const result: any = await doTRecordService.createBatch(ctx.userId, { records, source: 'CHAT' });
      created = Number(result.created ?? 0);
      total = Number(result.total ?? records.length);
      duplicated = result.duplicated === true;
      detail = result;
    } else {
      const payload = { ...(records[0] ?? draft), source: 'CHAT', note: source };
      const result: any = await doTRecordService.createRecord(ctx.userId, payload);
      created = result?.duplicated ? 0 : 1;
      total = 1;
      duplicated = result?.duplicated === true;
      detail = result;
    }

    const rows: WriteRowOutcome[] = Array.from({ length: total }).map((_, index) => ({
      writeKey: this.writeKey,
      action: index < created ? 'CREATED' : 'REPLAYED',
      rowId: null,
    }));

    const result: WriteExecutionResult & Record<string, any> = {
      writeKey: this.writeKey,
      handlerKey: String(node.handlerKey ?? this.writeKey),
      targetTable: this.targetTable,
      operation: 'INSERT',
      affectedRows: created,
      createdRows: created,
      updatedRows: 0,
      skippedRows: 0,
      replayedRows: Math.max(0, total - created),
      rows,
      // 供聊天答复直接使用的业务摘要（WriteExecutionResult 之外的附加字段）
      created,
      total,
      duplicated,
      record: isBatch ? null : detail,
      batch: isBatch ? detail : null,
    };

    // 对账闭环：本次登记覆盖到的「股票 + 日期」，把对账行置 RESOLVED
    try {
      await markReconcileResolved(ctx.userId, records.length ? records : (draft ? [draft] : []));
    } catch (error: any) {
      logger.warn(`[dot-write] 标记对账已处理失败: ${error?.message || error}`);
    }
    return result;
  },
};

// readPath 保留为后续扩展入参映射的工具（当前数据来自 vars/审批载荷）
void readPath;
