import { aiWorkflowApprovalService } from '../../../services/aiWorkflowApproval.service.js';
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
import { INVESTMENT_EVENT_CREATE_WRITE_SPEC } from '../writeCatalog.js';

/**
 * 聊天创建关注事件写节点（write.investmentEvent.create）
 *
 * 数据来源优先级：
 *   1) 确认卡片上用户改过的最终草稿（approval.decision_payload_json）；
 *   2) 解析节点输出 vars.eventParse.draft。
 * 落库复用 investmentEventService.create，保证必填校验、关联股票同步、
 * 创建后的异步 AI 评估与页面新增完全一致；这里不直连数据库。
 */

function parseJson(raw: any): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function resolveDraft(ctx: NodeContext, params: Record<string, any>): Promise<Record<string, any>> {
  // 聊天确认单直接执行路径：优先读注入的最终回填载荷，绕过 approval/工作流 run
  if (ctx.confirmPayload) {
    return { ...(ctx.confirmPayload as Record<string, any>) };
  }

  const approval = await aiWorkflowApprovalService.findLatestByRun(ctx.runId);
  const override = approval?.decisionPayloadJson ? parseJson(approval.decisionPayloadJson) : null;
  const fromVars = (ctx.vars?.eventParse as any)?.draft;
  const merged: Record<string, any> = {
    ...(fromVars && typeof fromVars === 'object' ? fromVars : {}),
    ...(params && typeof params === 'object' ? params : {}),
  };
  if (override && typeof override === 'object') {
    const overridden = override.draft && typeof override.draft === 'object' ? override.draft : override;
    Object.assign(merged, overridden);
  }
  return merged;
}

/** 关联股票只接受 { stockCode, stockName } 形态，空名称交给 service 兜底 */
function normalizeStockCodes(raw: any): Array<{ stockCode: string; stockName: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return { stockCode: item.trim(), stockName: '' };
      if (item && typeof item === 'object') {
        return { stockCode: textOf(item.stockCode), stockName: textOf(item.stockName) };
      }
      return null;
    })
    .filter((item): item is { stockCode: string; stockName: string } => Boolean(item?.stockCode));
}

export const investmentEventCreateWriteHandler: WriteNodeHandler = {
  writeKey: INVESTMENT_EVENT_CREATE_WRITE_SPEC.writeKey,
  targetTable: INVESTMENT_EVENT_CREATE_WRITE_SPEC.targetTable,
  operation: INVESTMENT_EVENT_CREATE_WRITE_SPEC.operation,
  allowedFields: INVESTMENT_EVENT_CREATE_WRITE_SPEC.allowedFields,
  keyFields: INVESTMENT_EVENT_CREATE_WRITE_SPEC.keyFields,
  maxRowsPerRun: INVESTMENT_EVENT_CREATE_WRITE_SPEC.maxRowsPerRun,
  configKeys: INVESTMENT_EVENT_CREATE_WRITE_SPEC.configKeys,
  paramSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['params'],
    properties: {
      params: {
        type: 'object',
        additionalProperties: false,
        // 必填项不在 schema 里拦：确认卡片允许先暂停、由用户在卡片上补全，
        // schema 校验发生在上游草稿上、早于 decisionPayload 合并，保留必填会让空字段卡片无法推进。
        // 真正的必填校验在 execute() 里做。
        required: [],
        properties: {
          title: { type: 'string' },
          content: { type: 'string' },
          occurredAt: { type: 'string' },
          level: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
          status: { type: 'string', enum: ['FOLLOWING', 'URGENT', 'IGNORED', 'DEFERRED'] },
          followExpireAt: { type: 'string' },
          note: { type: 'string' },
          stockCodes: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },

  async propose(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteProposal> {
    const params = resolveWriteParams(this, node, ctx).params as Record<string, any>;
    const draft = await resolveDraft(ctx, params);
    const title = textOf(draft.title);
    return {
      writeKey: this.writeKey,
      handlerKey: String(node.handlerKey ?? this.writeKey),
      targetTable: this.targetTable,
      operation: 'INSERT',
      keyFields: this.keyFields,
      proposedRows: [{
        title,
        content: textOf(draft.content) || null,
        occurredAt: textOf(draft.occurredAt),
        level: textOf(draft.level) || 'MEDIUM',
        status: textOf(draft.status) || 'FOLLOWING',
        followExpireAt: textOf(draft.followExpireAt) || null,
        note: textOf(draft.note) || null,
        stockCodes: normalizeStockCodes(draft.stockCodes).map((item) => item.stockCode),
      }],
      affectedRows: 1,
      wouldCreate: 1,
      wouldUpdate: 0,
      summary: `将创建关注事件：${title || '（待填写标题）'}`,
    };
  },

  async execute(node: WorkflowNodeDef, ctx: NodeContext): Promise<WriteExecutionResult> {
    const params = resolveWriteParams(this, node, ctx).params as Record<string, any>;
    const draft = await resolveDraft(ctx, params);
    const title = textOf(draft.title);
    const occurredAt = textOf(draft.occurredAt);
    if (!title) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '关注事件写节点缺少事件标题，无法创建');
    }
    if (!occurredAt) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '关注事件写节点缺少发生时间，无法创建');
    }

    let created: any = null;
    try {
      created = await investmentEventService.create({
        title,
        content: textOf(draft.content) || undefined,
        occurredAt,
        level: (textOf(draft.level) || 'MEDIUM') as any,
        status: (textOf(draft.status) || 'FOLLOWING') as any,
        followExpireAt: textOf(draft.followExpireAt) || undefined,
        note: textOf(draft.note) || undefined,
        stockCodes: normalizeStockCodes(draft.stockCodes),
      }, ctx.userId);
    } catch (error: any) {
      throw WorkflowError.from(ENGINE_ERRORS.NODE_FAILED, error?.message || '创建关注事件失败');
    }

    const rowId = Number(created?.id ?? 0) || null;
    const rows: WriteRowOutcome[] = [{ writeKey: this.writeKey, action: 'CREATED', rowId }];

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
      // 供聊天答复直接使用的业务摘要（WriteExecutionResult 之外的附加字段）
      message: `已创建关注事件：${title}（发生时间 ${occurredAt}）`,
      record: created,
    };
    return result;
  },
};

export const INVESTMENT_EVENT_CREATE_HANDLER = investmentEventCreateWriteHandler;
