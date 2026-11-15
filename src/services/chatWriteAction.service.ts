import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import { aiChatConfirmations } from '../db/schema.js';
import { generateUuid } from '../utils/uuid.js';
import { logger } from '../utils/logger.js';
import { ENGINE_ERRORS, WorkflowError, type NodeContext, type WorkflowNodeDef } from '../modules/ai-workflow/types.js';
import { getWriteHandler } from '../modules/ai-workflow/writeRegistry.js';
import { getWriteSpec } from '../modules/ai-workflow/writeCatalog.js';
import type { WriteNodeHandler } from '../modules/ai-workflow/writeContract.js';
import { aiToolService, type AllowedWriteTool } from './aiTool.service.js';
import { chatFormPrefillService } from './chatFormPrefill.service.js';

/**
 * 聊天写接口执行器（聊天动态化 P0）
 *
 * 写接口（ai_tools riskLevel=WRITE）不直接写库，而是先建独立确认单（ai_chat_confirmations），
 * 用户按工具预声明的 formSchema 回填 payload 后确认，才复用编译期固定的写 handler 落库。
 *
 * 安全边界：写 handler 仍编译期注册（writeRegistry），本服务只「引用」不「注册」；
 * 白名单由写 handler 自身的 paramSchema（additionalProperties:false）+ 字段映射保证，本服务不透传越权字段。
 */

/** 确认单默认有效时长（秒），与工作流审批默认一致 */
const CONFIRMATION_TIMEOUT_SECONDS = 3600;

export interface CreateChatConfirmationInput {
  userId: number;
  toolKey: string;
  draft?: Record<string, any> | null;
  bizKey?: string | null;
  messageUuid?: string | null;
  /** 用户原话：draft 缺渠道商 id 时用于按名称兜底匹配 */
  question?: string | null;
}

export interface ChatConfirmationView {
  id: number;
  uuid: string;
  userId: number;
  toolKey: string;
  bizKey: string | null;
  messageUuid: string | null;
  draft: any;
  formSchema: any;
  payload: any;
  status: string;
  expiresAt: Date;
  decidedAt: Date | null;
  createdAt: Date;
}

function toView(row: any): ChatConfirmationView {
  return {
    id: Number(row.id),
    uuid: row.uuid,
    userId: Number(row.userId),
    toolKey: row.toolKey,
    bizKey: row.bizKey ?? null,
    messageUuid: row.messageUuid ?? null,
    draft: row.draft ?? null,
    formSchema: row.formSchema ?? null,
    payload: row.payload ?? null,
    status: row.status,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt ?? null,
    createdAt: row.createdAt,
  };
}

/** 校验写工具合法：WRITE 白名单内 + 有静态契约 + 有编译期写 handler */
async function resolveWriteTool(toolKey: string): Promise<{ tool: AllowedWriteTool; handler: WriteNodeHandler }> {
  const key = String(toolKey ?? '').trim();
  const tool = (await aiToolService.getAllowedWriteTools()).find((item) => item.toolKey === key);
  if (!tool) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `写接口 ${key} 未开放或不存在`);
  }
  const spec = getWriteSpec(key);
  const handler = getWriteHandler(key);
  if (!spec || !handler) {
    throw WorkflowError.from(ENGINE_ERRORS.INVALID_DEFINITION, `写接口 ${key} 缺少编译期写 handler，无法执行`);
  }
  return { tool, handler };
}

/** 构造写 handler 所需的 node/ctx（无工作流 run 的直接执行路径） */
function buildNodeContext(userId: number, toolKey: string, payload: Record<string, any>): { node: WorkflowNodeDef; ctx: NodeContext } {
  const node: WorkflowNodeDef = {
    nodeKey: '__chat_confirm__',
    nodeType: 'write',
    handlerKey: toolKey,
    config: null,
  };
  const ctx: NodeContext = {
    runId: 0,
    workflowId: 0,
    versionId: 0,
    workflowKey: '__chat_confirm__',
    userId,
    input: {},
    prevOutput: null,
    outputs: {},
    attemptNo: 1,
    signal: new AbortController().signal,
    // channel 类写节点走 resolveWriteParams 读 params；dot/event 类写节点读 confirmPayload
    resolvedInputs: { params: payload },
    confirmPayload: payload,
  };
  return { node, ctx };
}

export const chatWriteActionService = {
  /** 建确认单：从 WRITE 工具复制 formSchema 快照，并按 ID 字段规则注入下拉选项与股票补全 */
  async createConfirmation(input: CreateChatConfirmationInput): Promise<ChatConfirmationView> {
    const { userId, toolKey, draft, bizKey, messageUuid, question } = input;
    const { tool } = await resolveWriteTool(toolKey);

    // ID → 下拉、股票名称↔代码补全：只增强本次快照，不改 ai_tools 的静态 formSchema
    const prepared = await chatFormPrefillService.prepare({
      userId: Number(userId),
      toolKey,
      draft: draft ?? null,
      formSchema: tool.formSchema ?? null,
      question: question ? String(question) : undefined,
    });

    const db = getDb();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + CONFIRMATION_TIMEOUT_SECONDS * 1000);
    expiresAt.setMilliseconds(0);

    const inserted = await db.insert(aiChatConfirmations).values({
      uuid: generateUuid(),
      userId,
      toolKey,
      bizKey: bizKey ? String(bizKey).slice(0, 64) : null,
      messageUuid: messageUuid ? String(messageUuid).slice(0, 36) : null,
      draft: prepared.draft ?? null,
      formSchema: prepared.formSchema ?? null,
      payload: null,
      status: 'PENDING',
      expiresAt,
    } as any).$returningId();

    const id = Number(inserted[0]?.id);
    const row = await db.select().from(aiChatConfirmations).where(eq(aiChatConfirmations.id, id)).limit(1);
    logger.info(`[chat-confirm] pending tool=${toolKey} id=${id} user=${userId}`);
    return toView(row[0]);
  },

  async getById(id: number): Promise<ChatConfirmationView | null> {
    const db = getDb();
    const rows = await db.select().from(aiChatConfirmations).where(eq(aiChatConfirmations.id, Number(id))).limit(1);
    return rows[0] ? toView(rows[0]) : null;
  },

  /** 按会话找回最新未决确认单（续聊/重试定位用） */
  async getPendingByBiz(userId: number, bizKey: string): Promise<ChatConfirmationView | null> {
    const db = getDb();
    const rows = await db
      .select()
      .from(aiChatConfirmations)
      .where(and(
        eq(aiChatConfirmations.userId, Number(userId)),
        eq(aiChatConfirmations.bizKey, String(bizKey ?? '').slice(0, 64)),
        eq(aiChatConfirmations.status, 'PENDING'),
      ))
      .orderBy(desc(aiChatConfirmations.id))
      .limit(1);
    return rows[0] ? toView(rows[0]) : null;
  },

  /** 用户确认：校验 → 复用写 handler 落库 → 标记 APPROVED */
  async confirm(userId: number, confirmationId: number, payload: Record<string, any>): Promise<any> {
    const current = await this.getById(confirmationId);
    if (!current) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '确认单不存在');
    }
    if (Number(current.userId) !== Number(userId)) {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '无权确认该确认单');
    }
    if (current.status !== 'PENDING') {
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, `确认单已处理（${current.status}），不可重复确认`);
    }
    if (current.expiresAt.getTime() <= Date.now()) {
      await this.markStatus(confirmationId, 'EXPIRED');
      throw WorkflowError.from(ENGINE_ERRORS.INVALID_INPUT, '确认单已过期，请重新发起');
    }

    const { handler } = await resolveWriteTool(current.toolKey);
    const { node, ctx } = buildNodeContext(userId, current.toolKey, payload ?? {});

    let result: any;
    try {
      result = await handler.execute(node, ctx);
    } catch (error: any) {
      logger.warn(`[chat-confirm] execute fail id=${confirmationId} tool=${current.toolKey} err=${error?.message}`);
      // 写失败保持 PENDING，允许用户修正后重试
      throw error;
    }

    const db = getDb();
    await db
      .update(aiChatConfirmations)
      .set({ status: 'APPROVED', payload: payload ?? null, decidedAt: new Date(), updatedAt: new Date() } as any)
      .where(eq(aiChatConfirmations.id, confirmationId));

    logger.info(`[chat-confirm] approved id=${confirmationId} tool=${current.toolKey} user=${userId}`);
    return result;
  },

  /** 用户取消：标记 REJECTED，不写库 */
  async reject(userId: number, confirmationId: number): Promise<ChatConfirmationView | null> {
    const current = await this.getById(confirmationId);
    if (!current || Number(current.userId) !== Number(userId)) return null;
    if (current.status !== 'PENDING') return current;
    const updated = await this.markStatus(confirmationId, 'REJECTED');
    logger.info(`[chat-confirm] rejected id=${confirmationId} tool=${current.toolKey} user=${userId}`);
    return updated;
  },

  async markStatus(confirmationId: number, status: 'APPROVED' | 'REJECTED' | 'EXPIRED'): Promise<ChatConfirmationView | null> {
    const db = getDb();
    await db
      .update(aiChatConfirmations)
      .set({ status, decidedAt: new Date(), updatedAt: new Date() } as any)
      .where(eq(aiChatConfirmations.id, Number(confirmationId)));
    return this.getById(confirmationId);
  },
};
