import { investmentEventService } from '../../../services/investmentEvent.service.js';
import {
  ENGINE_ERRORS,
  WorkflowError,
  type NodeContext,
  type WorkflowNodeDef,
} from '../types.js';
import {
  resolveWriteParams,
  type WriteExecutionResult,
  type WriteNodeHandler,
  type WriteProposal,
  type WriteRowOutcome,
} from '../writeContract.js';
import { INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC } from '../writeCatalog.js';

/**
 * 事件 AI 分析 v2 版本化写节点（write.investmentEvent.analysis）
 * 数据来自 normalize 节点输出（ctx.prevOutput），写库统一委托给
 * investmentEventService.persistAnalysisVersionFromWorkflow（固定事务，不直连任意 SQL）。
 */

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function resolvePayloadFromCtx(ctx: NodeContext): { analysis: any; meta: Record<string, any>; partial: boolean } {
  const prev = isPlainObject(ctx.prevOutput) ? ctx.prevOutput : {};
  const analysis = prev.analysis;
  if (!isPlainObject(analysis)) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '事件分析写节点缺少 analysis 结果，无法落库');
  }
  const meta = isPlainObject(prev.meta) ? prev.meta : {};
  return { analysis, meta, partial: Boolean(prev.partial) };
}

export const investmentEventAnalysisWriteHandler: WriteNodeHandler = {
  writeKey: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.writeKey,
  targetTable: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.targetTable,
  operation: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.operation,
  allowedFields: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.allowedFields,
  keyFields: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.keyFields,
  maxRowsPerRun: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.maxRowsPerRun,
  configKeys: INVESTMENT_EVENT_ANALYSIS_WRITE_SPEC.configKeys,
  paramSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {},
  },

  async propose(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteProposal> {
    // 触发参数校验（即使 config/inputs 为空也保持统一入口）
    resolveWriteParams(this, node, ctx);
    const { analysis, meta, partial } = resolvePayloadFromCtx(ctx);
    const eventId = Number(meta.eventId ?? (isPlainObject(ctx.input) ? ctx.input.eventId : 0)) || 0;
    const revisionId = Number(meta.revisionId ?? (isPlainObject(ctx.input) ? ctx.input.revisionId : 0)) || 0;
    const triggerType = String(meta.triggerType || 'AI');
    const runInput = isPlainObject(ctx.input) ? ctx.input : {};
    const row = {
      eventId,
      revisionId,
      triggerType,
      schemaVersion: String(analysis.schemaVersion || 'investment-event-analysis/v2'),
      summary: String(analysis.summary || '').slice(0, 200),
      factStatus: String(analysis.verification?.status || 'UNVERIFIABLE'),
      impactDirection: String(analysis.impact?.direction || 'UNKNOWN'),
      impactStrength: String(analysis.impact?.strength || 'UNKNOWN'),
      impactStartDate: analysis.impact?.startDate ?? null,
      impactEndDate: analysis.impact?.endDate ?? null,
      longTerm: Boolean(analysis.impact?.longTerm),
      partial,
      preserveManualPeriod: meta.preserveManualPeriod !== false,
      workflowRunId: ctx.runId,
      aiModeId: Number(runInput.aiModeId ?? 0) || null,
      aiModelId: Number(runInput.aiModelId ?? 0) || null,
      result: analysis,
    };
    return {
      writeKey: this.writeKey,
      handlerKey: String(node.handlerKey ?? this.writeKey),
      targetTable: this.targetTable,
      operation: 'INSERT',
      keyFields: this.keyFields,
      proposedRows: [row],
      affectedRows: 1,
      wouldCreate: 1,
      wouldUpdate: 0,
      summary: `将保存事件 #${eventId} 分析版本（核验=${row.factStatus}，方向=${row.impactDirection}，部分=${partial}）`,
    };
  },

  async execute(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteExecutionResult> {
    resolveWriteParams(this, node, ctx);
    const { analysis, meta, partial } = resolvePayloadFromCtx(ctx);
    const runInput = isPlainObject(ctx.input) ? ctx.input : {};
    const eventId = Number(meta.eventId ?? runInput.eventId ?? 0) || 0;
    const revisionId = Number(meta.revisionId ?? runInput.revisionId ?? 0) || 0;
    const triggerType = (String(meta.triggerType || runInput.triggerType || 'AI') === 'MANUAL_CORRECTION'
      ? 'MANUAL_CORRECTION'
      : 'AI') as 'AI' | 'MANUAL_CORRECTION';
    if (!eventId || !revisionId) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '事件分析写节点缺少 eventId/revisionId');
    }

    try {
      const saved = await investmentEventService.persistAnalysisVersionFromWorkflow({
        userId: ctx.userId,
        runId: ctx.runId,
        payload: {
          eventId,
          revisionId,
          triggerType,
          analysis,
          partial,
          preserveManualPeriod: meta.preserveManualPeriod !== false && runInput.preserveManualPeriod !== false,
          aiModeId: Number(runInput.aiModeId ?? 0) || null,
          aiModelId: Number(runInput.aiModelId ?? 0) || null,
        },
      });
      const rows: WriteRowOutcome[] = [{ writeKey: this.writeKey, action: 'CREATED', rowId: saved.versionId }];
      const result: WriteExecutionResult & Record<string, any> = {
        writeKey: this.writeKey,
        handlerKey: String(node.handlerKey ?? this.writeKey),
        targetTable: this.targetTable,
        operation: 'INSERT',
        affectedRows: 1,
        createdRows: 1,
        updatedRows: 0,
        skippedRows: 0,
        replayedRows: 0,
        rows,
        message: `已保存事件 #${eventId} 分析版本 #${saved.versionNo}`,
        versionId: saved.versionId,
        versionNo: saved.versionNo,
      };
      return result;
    } catch (error: any) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, error?.message || '事件分析版本落库失败');
    }
  },
};

export const INVESTMENT_EVENT_ANALYSIS_HANDLER = investmentEventAnalysisWriteHandler;
