import { aiWorkflowApprovalService } from '../../../services/aiWorkflowApproval.service.js';
import { doTRecordService } from '../../../services/doTRecord.service.js';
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

async function resolvePayload(ctx: NodeContext): Promise<{ draft: any; records: any[]; source: string }> {
  // 聊天确认单直接执行路径：优先读注入的最终回填载荷，绕过 approval/工作流 run
  if (ctx.confirmPayload) {
    const p = ctx.confirmPayload as any;
    const records = Array.isArray(p.records) ? p.records : [];
    const draft = p.draft ?? (records.length === 1 ? records[0] : null);
    const text = String(p.text ?? p.question ?? '').slice(0, 60);
    return { draft, records, source: `聊天登记：${text}` };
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
  return { draft, records, source: `聊天登记：${text}` };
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
    return result;
  },
};

// readPath 保留为后续扩展入参映射的工具（当前数据来自 vars/审批载荷）
void readPath;
